import { Op } from 'sequelize';

import { sequelize } from '../db';
import { BonusTransaction } from '../models/BonusTransaction';
import { User } from '../models/User';

type AppError = Error & { status?: number };

function createAppError(message: string, status: number): AppError {
  const error = new Error(message) as AppError;
  error.status = status;
  return error;
}

/** Available balance: sum of non-expired accruals minus sum of spends. */
export async function getAvailableBalance(userId: string): Promise<number> {
  const accruals = await BonusTransaction.findAll({
    where: {
      user_id: userId,
      type: 'accrual',
      [Op.or]: [
        { expires_at: null },
        { expires_at: { [Op.gt]: new Date() } },
      ],
    },
    attributes: ['amount'],
  });
  const spends = await BonusTransaction.findAll({
    where: { user_id: userId, type: 'spend' },
    attributes: ['amount'],
  });
  const accrualSum = accruals.reduce((s, t) => s + t.amount, 0);
  const spendSum = spends.reduce((s, t) => s + t.amount, 0);
  return accrualSum - spendSum;
}

/** Legacy: total accruals (ignoring expires and spends). Kept for compatibility. */
export async function getUserBalance(userId: string): Promise<number> {
  const accruals = await BonusTransaction.findAll({
    where: { user_id: userId, type: 'accrual' },
    attributes: ['amount'],
  });
  return accruals.reduce((sum, tx) => sum + tx.amount, 0);
}

export type SpendResult = { success: true; duplicated: boolean };

/**
 * Spend bonus with idempotency by (userId, requestId).
 * Uses transaction + row lock to prevent negative balance under concurrency.
 */
export async function spendBonus(
  userId: string,
  amount: number,
  requestId: string,
): Promise<SpendResult> {
  if (!requestId || typeof requestId !== 'string' || !requestId.trim()) {
    throw createAppError('requestId is required', 400);
  }
  const trimmedRequestId = requestId.trim();

  const result = await sequelize.transaction(async (transaction) => {
    const user = await User.findByPk(userId, {
      lock: transaction.LOCK.UPDATE,
      transaction,
    });
    if (!user) {
      throw createAppError('User not found', 404);
    }

    const existingSpend = await BonusTransaction.findOne({
      where: {
        user_id: userId,
        type: 'spend',
        request_id: trimmedRequestId,
      },
      transaction,
    });

    if (existingSpend) {
      if (existingSpend.amount !== amount) {
        throw createAppError(
          'requestId already used with a different payload',
          409,
        );
      }
      return { success: true as const, duplicated: true };
    }

    const accruals = await BonusTransaction.findAll({
      where: {
        user_id: userId,
        type: 'accrual',
        [Op.or]: [
          { expires_at: null },
          { expires_at: { [Op.gt]: new Date() } },
        ],
      },
      attributes: ['amount'],
      transaction,
    });
    const spends = await BonusTransaction.findAll({
      where: { user_id: userId, type: 'spend' },
      attributes: ['amount'],
      transaction,
    });
    const available =
      accruals.reduce((s, t) => s + t.amount, 0) -
      spends.reduce((s, t) => s + t.amount, 0);

    if (available < amount) {
      throw createAppError('Not enough bonus', 400);
    }

    await BonusTransaction.create(
      {
        user_id: userId,
        type: 'spend',
        amount,
        expires_at: null,
        request_id: trimmedRequestId,
      },
      { transaction },
    );

    return { success: true as const, duplicated: false };
  });

  return result;
}

/**
 * Create a spend record for expiring an accrual (no balance check).
 * Idempotent by request_id: does nothing if spend with this request_id already exists for user.
 */
export async function createExpireSpend(
  userId: string,
  amount: number,
  requestId: string,
): Promise<{ created: boolean }> {
  const existing = await BonusTransaction.findOne({
    where: {
      user_id: userId,
      type: 'spend',
      request_id: requestId,
    },
  });
  if (existing) {
    return { created: false };
  }
  await BonusTransaction.create({
    user_id: userId,
    type: 'spend',
    amount,
    expires_at: null,
    request_id: requestId,
  });
  return { created: true };
}
