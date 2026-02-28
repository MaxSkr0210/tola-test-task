import { NextFunction, Request, Response } from "express";

import { bonusQueue } from "../queue";
import { spendBonus } from "../services/bonus.service";

type AppError = Error & { status?: number };

function createAppError(message: string, status: number): AppError {
  const error = new Error(message) as AppError;
  error.status = status;
  return error;
}

export async function spendUserBonus(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const requestId = req.requestId;
    if (!requestId) {
      throw createAppError("requestId or Idempotency-Key is required", 400);
    }

    const amount = Number(req.body?.amount);
    if (!Number.isInteger(amount) || amount <= 0) {
      throw createAppError("amount must be a positive integer", 400);
    }

    const result = await spendBonus(req.params.id, amount, requestId);

    res.json({ success: result.success, duplicated: result.duplicated });
  } catch (error) {
    next(error);
  }
}

const EXPIRE_ACCRUALS_JOB_ID = "expire-accruals";

export async function enqueueExpireAccrualsJob(
  _req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    await bonusQueue.add(
      "expireAccruals",
      { createdAt: new Date().toISOString() },
      {
        jobId: EXPIRE_ACCRUALS_JOB_ID,
        attempts: 3,
        backoff: { type: "exponential", delay: 1000 },
      },
    );

    res.json({ queued: true });
  } catch (error) {
    next(error);
  }
}
