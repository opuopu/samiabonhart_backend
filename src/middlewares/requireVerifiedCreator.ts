import { NextFunction, Request, Response } from 'express';
import httpStatus from 'http-status';
import AppError from '../errors/AppError';
import { isIdVerified } from '../lib/idVerified';
import { prisma } from '../lib/prisma';
import catchAsync from '../utils/catchAsync';

/**
 * Use after auth(). Lets only creators whose ID was verified by Persona through
 * (VER-04: unverified creators can't go online or accept bookings).
 */
const requireVerifiedCreator = catchAsync(async (req: Request, res: Response, next: NextFunction) => {
  const userId = req.user?.id as string | undefined;
  if (!userId) throw new AppError(httpStatus.UNAUTHORIZED, 'You are not authorized!');

  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { role: true, idStatus: true, blueCheck: true },
  });
  if (!user || (user.role !== 'CREATOR' && user.role !== 'BOTH')) {
    throw new AppError(httpStatus.FORBIDDEN, 'Only creators can do this.');
  }
  if (!isIdVerified(user)) {
    throw new AppError(httpStatus.FORBIDDEN, 'Finish setup to get booked: verify your ID first.');
  }
  next();
});

export default requireVerifiedCreator;
