import httpStatus from 'http-status';
import { codedError } from '../../errors/AppError';
import { prisma } from '../../lib/prisma';

export const MEETUP_ACCESS_LOST = 'MEETUP_ACCESS_LOST';

/** True while a strike that takes the Trusted badge and meetup access stands. A lifted strike does not count. */
export async function meetupAccessLost(userId: string): Promise<boolean> {
  const strike = await prisma.strike.findFirst({
    where: { userId, level: { in: ['TRUSTED_LOSS', 'REMOVAL'] }, liftedAt: null },
    select: { id: true },
  });
  return strike !== null;
}

/** Hosting, joining and the circle chat. Leaving and cancelling stay open, so nobody's money is stuck. */
export async function assertMeetupAccess(userId: string): Promise<void> {
  if (await meetupAccessLost(userId)) {
    throw codedError(httpStatus.FORBIDDEN, 'You lost access to meetups after repeated rule breaks. Contact support if you think this is wrong.', MEETUP_ACCESS_LOST);
  }
}
