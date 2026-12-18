import { Request, Response } from 'express';
import httpStatus from 'http-status';
import catchAsync from '../utils/catchAsync';

/** Why Plus is needed, for screens that show a different text per case (ADR-0020). */
export type UpgradeReason = 'offer_requires_plus' | 'remote_requires_plus';

/** Thrown when a free user asks for something only Plus can open. Answered as 402 { upgrade: true }. */
export class UpgradeRequiredError extends Error {
  constructor(
    message = 'Makora Plus is needed for this',
    public readonly reason?: UpgradeReason,
  ) {
    super(message);
    this.name = 'UpgradeRequiredError';
  }
}

/** 402 body the app reads to open the Plus paywall. */
export function sendUpgrade(res: Response, err: UpgradeRequiredError) {
  const body = { upgrade: true, ...(err.reason ? { reason: err.reason } : {}) };
  res.status(httpStatus.PAYMENT_REQUIRED).json({ success: false, message: err.message, data: body, ...body });
}

/** catchAsync that answers UpgradeRequiredError with the 402 body. */
export const upgradeGuard = (fn: (req: Request, res: Response) => Promise<void>) =>
  catchAsync(async (req: Request, res: Response) => {
    try {
      await fn(req, res);
    } catch (e) {
      if (e instanceof UpgradeRequiredError) return sendUpgrade(res, e);
      throw e;
    }
  });
