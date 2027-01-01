import { NextFunction, Request, Response } from 'express';
import httpStatus from 'http-status';
import { codedError } from '../../errors/AppError';
import { isStudio } from '../../lib/plus';
import { prisma } from '../../lib/prisma';
import { ruleBool } from '../../lib/ruleNumber';
import catchAsync from '../../utils/catchAsync';

/** Set on res.locals by the two guards below. */
export type TStudioCtx = { creatorId: string; userId: string; active: boolean; left: boolean };
export const studioCtx = (res: Response) => res.locals.studio as TStudioCtx;

export const studioOn = () => ruleBool('STUDIO_ENABLED');

async function assertStudioOn(): Promise<void> {
  if (!(await studioOn())) throw codedError(httpStatus.NOT_FOUND, 'Makora Studio is not open yet.', 'STUDIO_OFF');
}

/** For routes without login that belong to Studio. */
export const requireStudioOn = catchAsync(async (_req: Request, _res: Response, next: NextFunction) => {
  await assertStudioOn();
  next();
});

async function load(userId: string): Promise<TStudioCtx> {
  await assertStudioOn();
  const creator = await prisma.creatorProfile.findUnique({ where: { userId }, select: { id: true, status: true } });
  if (!creator) throw codedError(httpStatus.FORBIDDEN, 'Makora Studio is for creators.', 'STUDIO_REQUIRED');
  return { creatorId: creator.id, userId, active: creator.status !== 'LEFT' && (await isStudio(userId)), left: creator.status === 'LEFT' };
}

/** True when this creator had Studio before: what they made stays readable after the plan ended. */
export async function hadStudio(userId: string, creatorId: string): Promise<boolean> {
  const sub = await prisma.subscription.findFirst({ where: { userId, tier: 'STUDIO' }, select: { id: true } });
  return !!(sub ?? (await prisma.studioProfile.findUnique({ where: { creatorId }, select: { creatorId: true } })));
}

/** Use after auth(). For everything that creates, changes or sends: an active Studio plan is needed. */
export const requireStudio = catchAsync(async (req: Request, res: Response, next: NextFunction) => {
  const ctx = await load(req.user.id);
  if (ctx.left) throw codedError(httpStatus.FORBIDDEN, 'You left Makora as a creator, so Studio is read-only.', 'STUDIO_REQUIRED');
  if (!ctx.active) throw codedError(httpStatus.FORBIDDEN, 'You need Makora Studio for this.', 'STUDIO_REQUIRED');
  res.locals.studio = ctx;
  next();
});

/** Use after auth(). For reading and downloading: an active plan, or one that ended (read-only). */
export const requireStudioRead = catchAsync(async (req: Request, res: Response, next: NextFunction) => {
  const ctx = await load(req.user.id);
  if (!ctx.active && !(await hadStudio(ctx.userId, ctx.creatorId))) {
    throw codedError(httpStatus.FORBIDDEN, 'You need Makora Studio for this.', 'STUDIO_REQUIRED');
  }
  res.locals.studio = ctx;
  next();
});
