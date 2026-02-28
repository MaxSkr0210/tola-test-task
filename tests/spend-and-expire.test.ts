import request from "supertest";

import app from "../src/app";
import { sequelize } from "../src/db";
import { BonusTransaction } from "../src/models/BonusTransaction";
import { User } from "../src/models/User";
import { bonusQueue } from "../src/queue";
import { redis } from "../src/redis";
import { createExpireSpend } from "../src/services/bonus.service";

const cleanBonusTransactions = async () => {
  await BonusTransaction.destroy({ where: {}, force: true });
};

const createUser = async (name: string) => {
  const [user] = await User.findOrCreate({
    where: { name },
    defaults: { name },
  });
  return user.id;
};

beforeAll(async () => {
  await sequelize.authenticate();
});

afterAll(async () => {
  await sequelize.close();
  await bonusQueue.close();
  await redis.quit();
});

describe("POST /users/:id/spend", () => {
  let userId: string;

  beforeAll(async () => {
    userId = await createUser("spend-test-user");
  });

  beforeEach(async () => {
    await cleanBonusTransactions();
  });

  describe("1. Idempotency: same requestId does not create second spend", () => {
    it("returns 200 duplicated: false on first spend, 200 duplicated: true on repeat", async () => {
      await BonusTransaction.create({
        user_id: userId,
        type: "accrual",
        amount: 50,
        expires_at: null,
        request_id: null,
      });

      const res1 = await request(app)
        .post(`/users/${userId}/spend`)
        .send({ amount: 10, requestId: "req-1" })
        .expect(200);

      expect(res1.body).toEqual({ success: true, duplicated: false });

      const res2 = await request(app)
        .post(`/users/${userId}/spend`)
        .send({ amount: 10, requestId: "req-1" })
        .expect(200);

      expect(res2.body).toEqual({ success: true, duplicated: true });

      const spends = await BonusTransaction.findAll({
        where: { user_id: userId, type: "spend" },
      });
      expect(spends).toHaveLength(1);
      expect(spends[0].amount).toBe(10);
      expect(spends[0].request_id).toBe("req-1");
    });

    it("prefers Idempotency-Key header over body.requestId", async () => {
      await BonusTransaction.create({
        user_id: userId,
        type: "accrual",
        amount: 20,
        expires_at: null,
        request_id: null,
      });

      await request(app)
        .post(`/users/${userId}/spend`)
        .set("Idempotency-Key", "header-key")
        .send({ amount: 5, requestId: "body-key" })
        .expect(200);

      const spend = await BonusTransaction.findOne({
        where: { user_id: userId, type: "spend", request_id: "header-key" },
      });
      expect(spend).not.toBeNull();
    });

    it("returns 409 when same requestId used with different amount", async () => {
      await BonusTransaction.create({
        user_id: userId,
        type: "accrual",
        amount: 100,
        expires_at: null,
        request_id: null,
      });

      await request(app)
        .post(`/users/${userId}/spend`)
        .send({ amount: 10, requestId: "same-id" })
        .expect(200);

      const res = await request(app)
        .post(`/users/${userId}/spend`)
        .send({ amount: 20, requestId: "same-id" })
        .expect(409);

      expect(res.body.message).toMatch(/different payload|already used/i);

      const spends = await BonusTransaction.findAll({
        where: { user_id: userId, type: "spend" },
      });
      expect(spends).toHaveLength(1);
      expect(spends[0].amount).toBe(10);
    });
  });

  describe("2. Expired accrual is not in available balance", () => {
    it("spend fails with 400 when only accruals are expired", async () => {
      const past = new Date(Date.now() - 60000);
      await BonusTransaction.create({
        user_id: userId,
        type: "accrual",
        amount: 100,
        expires_at: past,
        request_id: null,
      });

      const res = await request(app)
        .post(`/users/${userId}/spend`)
        .send({ amount: 100, requestId: "req-1" })
        .expect(400);

      expect(res.body.message).toMatch(/not enough bonus/i);

      const spends = await BonusTransaction.findAll({
        where: { user_id: userId, type: "spend" },
      });
      expect(spends).toHaveLength(0);
    });

    it("only non-expired accruals count toward balance", async () => {
      const past = new Date(Date.now() - 60000);
      const future = new Date(Date.now() + 60000);
      await BonusTransaction.create({
        user_id: userId,
        type: "accrual",
        amount: 50,
        expires_at: past,
        request_id: null,
      });
      await BonusTransaction.create({
        user_id: userId,
        type: "accrual",
        amount: 30,
        expires_at: future,
        request_id: null,
      });

      await request(app)
        .post(`/users/${userId}/spend`)
        .send({ amount: 30, requestId: "req-1" })
        .expect(200);

      await request(app)
        .post(`/users/${userId}/spend`)
        .send({ amount: 1, requestId: "req-2" })
        .expect(400);
    });
  });

  describe("3. Concurrent spends do not lead to negative balance", () => {
    it("total spend does not exceed available balance under parallel requests", async () => {
      await BonusTransaction.create({
        user_id: userId,
        type: "accrual",
        amount: 100,
        expires_at: null,
        request_id: null,
      });

      const requestIds = Array.from({ length: 15 }, (_, i) => `req-${i}`);
      const results = await Promise.allSettled(
        requestIds.map((id) =>
          request(app)
            .post(`/users/${userId}/spend`)
            .send({ amount: 10, requestId: id }),
        ),
      );

      const ok = results.filter(
        (r) => r.status === "fulfilled" && r.value.status === 200,
      );
      const failed = results.filter(
        (r) => r.status === "fulfilled" && r.value.status !== 200,
      ) as PromiseFulfilledResult<request.Response>[];

      expect(ok.length).toBeLessThanOrEqual(10);
      failed.forEach((r) => expect(r.value.status).toBe(400));

      const spends = await BonusTransaction.findAll({
        where: { user_id: userId, type: "spend" },
        attributes: ["amount"],
      });
      const totalSpent = spends.reduce((s, t) => s + t.amount, 0);
      expect(totalSpent).toBeLessThanOrEqual(100);
      expect(totalSpent).toBe(ok.length * 10);
    }, 15000);
  });
});

describe("4. Expire accruals idempotency (queue business logic)", () => {
  let userId: string;

  beforeAll(async () => {
    userId = await createUser("expire-test-user");
  });

  beforeEach(async () => {
    await cleanBonusTransactions();
  });

  it("repeated expire processing does not create duplicate spends per accrual", async () => {
    const past = new Date(Date.now() - 60000);
    const accrual = await BonusTransaction.create({
      user_id: userId,
      type: "accrual",
      amount: 25,
      expires_at: past,
      request_id: null,
    });

    const requestId = `expire:${accrual.id}`;

    const r1 = await createExpireSpend(userId, accrual.amount, requestId);
    expect(r1.created).toBe(true);

    const r2 = await createExpireSpend(userId, accrual.amount, requestId);
    expect(r2.created).toBe(false);

    const spends = await BonusTransaction.findAll({
      where: { user_id: userId, type: "spend", request_id: requestId },
    });
    expect(spends).toHaveLength(1);
    expect(spends[0].amount).toBe(25);
  });
});
