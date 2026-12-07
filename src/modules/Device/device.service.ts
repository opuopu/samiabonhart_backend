import httpStatus from 'http-status';
import AppError from '../../errors/AppError';
import { prisma } from '../../lib/prisma';

/** Register a push token. If the token was on another account (shared phone), it moves to this one. */
const register = (userId: string, input: { pushToken: string; platform: string }) =>
  prisma.device.upsert({
    where: { pushToken: input.pushToken },
    create: { userId, ...input },
    update: { userId, platform: input.platform, lastSeenAt: new Date() },
  });

const remove = async (userId: string, pushToken: string) => {
  const res = await prisma.device.deleteMany({ where: { pushToken, userId } });
  if (res.count === 0) throw new AppError(httpStatus.NOT_FOUND, 'Device not found');
  return { removed: true };
};

export const DeviceService = { register, remove };
