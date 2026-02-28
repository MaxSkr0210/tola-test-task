import { Op } from "sequelize";
import { Queue, Worker } from "bullmq";

import { BonusTransaction } from "./models/BonusTransaction";
import { createExpireSpend } from "./services/bonus.service";
import { redis } from "./redis";

const queueConnection = redis.duplicate();

export const bonusQueue = new Queue("bonusQueue", {
  connection: queueConnection,
});

let expireAccrualsWorker: Worker | null = null;

export function startExpireAccrualsWorker(): Worker {
  if (expireAccrualsWorker) {
    return expireAccrualsWorker;
  }

  expireAccrualsWorker = new Worker(
    "bonusQueue",
    async (job) => {
      if (job.name !== "expireAccruals") {
        return;
      }

      const expired = await BonusTransaction.findAll({
        where: {
          type: "accrual",
          expires_at: { [Op.lt]: new Date() },
        },
        attributes: ["id", "user_id", "amount"],
      });

      for (const accrual of expired) {
        const requestId = `expire:${accrual.id}`;
        await createExpireSpend(accrual.user_id, accrual.amount, requestId);
      }
    },
    {
      connection: redis.duplicate(),
      concurrency: 1,
    },
  );

  expireAccrualsWorker.on("failed", (job, err) => {
    console.error(`[worker] failed, jobId=${job?.id}`, err);
  });

  return expireAccrualsWorker;
}
