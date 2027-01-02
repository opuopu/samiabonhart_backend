import httpStatus from 'http-status';
import AppError, { codedError } from '../../errors/AppError';
import { prisma } from '../../lib/prisma';
import { tell } from '../../lib/tell';
import { wasRejected } from '../Meetup/meetup.hosting';
import { lockMeetup } from '../Meetup/meetup.rules';
import { cancelMeetup } from '../Meetup/meetup.service';
import { reasonText } from '../SeatPayment/eventCancel';
import { hasBookedSeats } from '../SeatPayment/seatPayment.service';
import { TAKEN_STATUSES } from '../SeatPayment/seatPayment.store';
import { MEETUP_ACCESS_LOST, meetupAccessLost } from '../Strike/meetupAccess';
import { auditCancel, withAudit } from './admin.audit';

const NOTHING_CANCELLED = { cancelled: false, refundCents: 0, people: 0 };

const REASON_MAX = 300;

/** The host reads the reason and acts on it, so there must be one. */
function assertReason(reason?: string): asserts reason is string {
  if (!reason) throw new AppError(httpStatus.BAD_REQUEST, 'Tell the host why it is not approved.');
  if (reason.length > REASON_MAX) throw new AppError(httpStatus.BAD_REQUEST, `Keep the reason to ${REASON_MAX} characters.`);
}

/** Not approved, only while nobody has a seat. False when something changed in between, such as a second press. */
const notApproved = (adminId: string, id: string, approved: boolean, reason: string) =>
  prisma.$transaction(async (tx) => {
    await lockMeetup(tx, id);
    if (!approved && (await wasRejected(id, tx))) return false;
    const done = await tx.meetup.updateMany({
      where: { id, approved, cancelledAt: null, rsvps: { none: { paymentStatus: { in: TAKEN_STATUSES } } } },
      data: { approved: false },
    });
    if (done.count !== 1) return false;
    await tx.auditLog.create({ data: { at: new Date(), adminId, action: 'MEETUP_REJECT', target: `meetup:${id}`, meta: { reason } } });
    return true;
  });

/**
 * Approve a meetup, reject it, or take the approval back. With booked seats taking it back is a cancel by Makora:
 * everyone gets all their money back. Without seats the meetup is not approved until the host changes it or staff
 * approve it after all. Pressing twice changes nothing more.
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
    if (!m.approved && (await wasRejected(id))) return { ...m, ...NOTHING_CANCELLED };
    assertReason(reason);
    if (await notApproved(adminId, id, m.approved, reason)) {
      const what = m.approved ? 'took back the approval of' : 'did not approve';
      // A meetup that started can no longer be changed.
      const next = m.startsAt > new Date() ? ' Change it and we look again.' : '';
      tell(m.hostId, m.approved ? 'meetup.approval_withdrawn' : 'meetup.rejected', { meetupId: id }, 'Your meetup is not approved',
        `Makora ${what} ${m.title}.${reasonText(reason)}${next}`);
      return { ...m, approved: false, ...NOTHING_CANCELLED };
    }
  }
  throw new AppError(httpStatus.CONFLICT, 'This meetup just changed. Try again.');
}
