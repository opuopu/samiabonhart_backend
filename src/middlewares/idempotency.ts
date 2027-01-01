import { NextFunction, Request, Response } from 'express';
import httpStatus from 'http-status';
import type { Prisma } from '../../generated/prisma/client';
import { codedError } from '../errors/AppError';
import { getBusinessRule } from '../lib/businessRules';
import { logger } from '../lib/logger';
import { prisma } from '../lib/prisma';
import catchAsync from '../utils/catchAsync';

// SYS-07: a retried mutation with the same Idempotency-Key gets the saved answer instead of running twice.
// Mount after auth(): keys are scoped per user.

const HOUR = 3_600_000;
const DEFAULT_TTL_HOURS = 24;
/** statusCode 0 marks a request that is still running. */
const PENDING = 0;
const METHODS = ['POST', 'PUT', 'PATCH', 'DELETE'];
const KEY_RE = /^[A-Za-z0-9_:.-]{8,128}$/;
/** Not saved, so the same key may be retried: auth, Plus needed, conflicts, rate limits and server errors. */
const RETRYABLE = new Set([401, 402, 403, 409, 423, 429]);

export async function idempotencyTtlHours(): Promise<number> {
  try {
    const v = Number(await getBusinessRule<unknown>('IDEMPOTENCY_TTL_HOURS'));
    if (Number.isFinite(v) && v > 0) return v;
  } catch (err) {
    if (!(err instanceof Error && err.message.includes('is not set'))) throw err;
  }
  return DEFAULT_TTL_HOURS;
}

const isUniqueClash = (err: unknown) => (err as { code?: string } | null)?.code === 'P2002';

export const shouldStore = (status: number) => status >= 200 && status < 500 && !RETRYABLE.has(status);

export const idempotency = catchAsync(async (req: Request, res: Response, next: NextFunction) => {
  const key = req.header('Idempotency-Key');
  const userId = (req.user as { id?: string } | undefined)?.id;
  if (!key || !userId || !METHODS.includes(req.method)) return next();
  if (!KEY_RE.test(key)) throw codedError(httpStatus.BAD_REQUEST, 'Idempotency-Key is not valid', 'IDEMPOTENCY_KEY_INVALID');

  const path = (req.originalUrl || req.url).split('?')[0];
  const where = { key_userId: { key, userId } };
  const ttlMs = (await idempotencyTtlHours()) * HOUR;

  const existing = await prisma.idempotencyKey.findUnique({ where });
  if (existing && Date.now() - existing.createdAt.getTime() > ttlMs) {
    await prisma.idempotencyKey.deleteMany({ where: { id: existing.id } });
  } else if (existing) {
    if (existing.method !== req.method || existing.path !== path) {
      throw codedError(httpStatus.UNPROCESSABLE_ENTITY, 'This Idempotency-Key was used for another request', 'IDEMPOTENCY_KEY_REUSED');
    }
    if (existing.statusCode === PENDING) {
      throw codedError(httpStatus.CONFLICT, 'This request is still being processed', 'REQUEST_IN_PROGRESS');
    }
    res.setHeader('Idempotent-Replayed', 'true');
    res.status(existing.statusCode).json(existing.responseBody);
    return;
  }

  // Claim the key first, so a double tap that arrives in parallel gets "in progress".
  let rowId: string;
  try {
    const row = await prisma.idempotencyKey.create({
      data: { key, userId, method: req.method, path, statusCode: PENDING, responseBody: {} },
    });
    rowId = row.id;
  } catch (err) {
    if (isUniqueClash(err)) throw codedError(httpStatus.CONFLICT, 'This request is still being processed', 'REQUEST_IN_PROGRESS');
    throw err;
  }

  let settled = false;
  const release = () =>
    prisma.idempotencyKey.deleteMany({ where: { id: rowId, statusCode: PENDING } }).catch((err: unknown) => {
      logger.warn({ err, key }, 'idempotency key release failed');
    });

  const save = (status: number, body: unknown) =>
    prisma.idempotencyKey
      .update({
        where: { id: rowId },
        data: { statusCode: status, responseBody: (body ?? null) as Prisma.InputJsonValue },
      })
      .catch((err: unknown) => logger.warn({ err, key }, 'idempotency response save failed'));

  // The answer leaves only after the key is saved or freed, so a retry right after it is never told "in progress".
  const json = res.json.bind(res);
  res.json = (body: unknown) => {
    if (settled) return res;
    settled = true;
    const status = res.statusCode;
    void Promise.resolve(shouldStore(status) ? save(status, body) : release())
      .then(() => {
        res.json = json;
        if (!res.headersSent) res.status(status).json(body);
      })
      .catch(next);
    return res;
  };
  // Response ended without a JSON body (or the client went away): free the key for a retry.
  res.on('close', () => {
    if (!settled) {
      settled = true;
      void release();
    }
  });
  next();
});

/** Job: drop saved responses older than IDEMPOTENCY_TTL_HOURS. */
export async function purgeIdempotencyKeys(now = new Date()): Promise<number> {
  const cutoff = new Date(now.getTime() - (await idempotencyTtlHours()) * HOUR);
  const res = await prisma.idempotencyKey.deleteMany({ where: { createdAt: { lt: cutoff } } });
  return res.count;
}
