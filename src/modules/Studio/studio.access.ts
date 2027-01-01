import { NextFunction, Request, Response } from 'express';
import httpStatus from 'http-status';
import { codedError } from '../../errors/AppError';
import { isStudio } from '../../lib/plus';
import { prisma } from '../../lib/prisma';
import { ruleBool } from '../../lib/ruleNumber';
import catchAsync from '../../utils/catchAsync';

/** Set on res.locals by the two guards below. */
export type TStudioCtx = { creatorId: string; userId: string; active: boolean };
export const studioCtx = (res: Response) => res.locals.studio as TStudioCtx;

async function load(userId: string): Promise<TStudioCtx> {
  if (!(await ruleBool('STUDIO_ENABLED'))) throw codedError(httpStatus.NOT_FOUND, 'Makora Studio is not open yet.', 'STUDIO_OFF');
  const creator = await prisma.creatorProfile.findUnique({ where: { userId }, select: { id: true } });
  if (!creator) throw codedError(httpStatus.FORBIDDEN, 'Makora Studio is for creators.', 'STUDIO_REQUIRED');
  return { creatorId: creator.id, userId, active: await isStudio(userId) };
}

/** Use after auth(). For everything that creates, changes or sends: an active Studio plan is needed. */
export const requireStudio = catchAsync(async (req: Request, res: Response, next: NextFunction) => {
  const ctx = await load(req.user.id);
  if (!ctx.active) throw codedError(httpStatus.FORBIDDEN, 'You need Makora Studio for this.', 'STUDIO_REQUIRED');
  res.locals.studio = ctx;
  next();
});

/** Use after auth(). For reading and downloading: an active plan, or one that ended (read-only). */
export const requireStudioRead = catchAsync(async (req: Request, res: Response, next: NextFunction) => {
  const ctx = await load(req.user.id);
  if (!ctx.active) {
    const had = await prisma.subscription.findFirst({ where: { userId: ctx.userId, tier: 'STUDIO' }, select: { id: true } });
    const profile = had ?? (await prisma.studioProfile.findUnique({ where: { creatorId: ctx.creatorId }, select: { creatorId: true } }));
    if (!profile) throw codedError(httpStatus.FORBIDDEN, 'You need Makora Studio for this.', 'STUDIO_REQUIRED');
  }
  res.locals.studio = ctx;
  next();
});
