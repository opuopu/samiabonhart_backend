import httpStatus from 'http-status';
import AppError, { codedError } from '../../errors/AppError';
import { prisma } from '../../lib/prisma';
import { tell } from '../../lib/tell';
import { cancelMeetup } from '../Meetup/meetup.service';
import { reasonText } from '../SeatPayment/eventCancel';
import { hasBookedSeats } from '../SeatPayment/seatPayment.service';
import { TAKEN_STATUSES } from '../SeatPayment/seatPayment.store';
import { MEETUP_ACCESS_LOST, meetupAccessLost } from '../Strike/meetupAccess';
import { auditCancel, withAudit } from './admin.audit';

const NOTHING_CANCELLED = { cancelled: false, refundCents: 0, people: 0 };

/** Back to waiting, only while nobody has a seat. False when something changed in between. */
const backToWaiting = (adminId: string, id: string, reason?: string) =>
  prisma.$transaction(async (tx) => {
    const done = await tx.meetup.updateMany({
      where: { id, approved: true, cancelledAt: null, rsvps: { none: { paymentStatus: { in: TAKEN_STATUSES } } } },
      data: { approved: false },
    });
    if (done.count !== 1) return false;
    await tx.auditLog.create({ data: { adminId, action: 'MEETUP_REJECT', target: `meetup:${id}`, ...(reason ? { meta: { reason } } : {}) } });
    return true;
  });

/**
 * Approve a meetup, or take the approval back. With booked seats taking it back is a cancel by Makora: everyone
 * gets all their money back. Without seats the meetup waits for approval again. Pressing twice changes nothing more.
 */
export async function setMeetupApproval(adminId: string, id: string, approved: boolean, reason?: string) {
  const target = `meetup:${id}`;
  for (let tries = 0; tries < 3; tries++) {
    const m = await prisma.meetup.findUnique({ where: { id } });
    if (!m) throw new AppError(httpStatus.NOT_FOUND, 'Meetup not found');
    if (approved) {
      if (m.cancelledAt) throw new AppError(httpStatus.CONFLICT, 'This meetup is cancelled');
      if (await meetupAccessLost(m.hostId)) {
        throw codedError(httpStatus.CONFLICT, 'The host lost meetup access after a strike. Lift the strike first.', MEETUP_ACCESS_LOST);
      }
      let first = false;
      const saved = await withAudit(adminId, 'MEETUP_APPROVE', target, undefined, async (tx) => {
        first = (await tx.meetup.updateMany({ where: { id, approved: false }, data: { approved } })).count === 1;
        return tx.meetup.update({ where: { id }, data: { approved } });
      });
      if (first) tell(m.hostId, 'meetup.approved', { meetupId: id }, 'Your meetup is approved', `${m.title} is now listed and people can join.`);
      return { ...saved, ...NOTHING_CANCELLED };
    }
    if (m.cancelledAt || (await hasBookedSeats('meetup', id))) {
      // `approved` stays as it is, so the people who had a seat can still open the meetup and see what happened.
      const out = await auditCancel(adminId, 'MEETUP_CANCEL', target, () => cancelMeetup(null, id, new Date(), reason), reason);
      const now = await prisma.meetup.findUnique({ where: { id } });
      return { ...(now ?? m), ...out };
    }
    if (!m.approved) return { ...m, ...NOTHING_CANCELLED };
    if (await backToWaiting(adminId, id, reason)) {
      tell(m.hostId, 'meetup.approval_withdrawn', { meetupId: id }, 'Your meetup is waiting for approval again',
        `Makora took back the approval of ${m.title}.${reasonText(reason)} Nobody can join until it is approved again.`);
      return { ...m, approved: false, ...NOTHING_CANCELLED };
    }
  }
  throw new AppError(httpStatus.CONFLICT, 'This meetup just changed. Try again.');
}
