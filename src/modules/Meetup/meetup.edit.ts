import httpStatus from 'http-status';
import type { Prisma } from '../../../generated/prisma/client';
import config from '../../config';
import AppError, { codedError } from '../../errors/AppError';
import { sendEmail } from '../../lib/email';
import { logger } from '../../lib/logger';
import { prisma } from '../../lib/prisma';
import { tell } from '../../lib/tell';
import { roundCoord } from '../Profile/profile.constant';
import { meetupCancelled, TAKEN_STATUSES } from '../SeatPayment/seatPayment.store';
import { assertMeetupAccess } from '../Strike/meetupAccess';
import { SENT_AGAIN, wasRejected } from './meetup.hosting';
import { assertMeetupCapacity, assertMeetupPrice, assertMeetupText, lockMeetup, takenSeats } from './meetup.rules';

export type TMeetupPatch = {
  title?: string; description?: string | null; startsAt?: Date; placeText?: string; lat?: number; lng?: number; capacity?: number; priceCents?: number;
};

/** People who booked get at least this long to use their refund, and no surprise shortly before the start. */
const NOTICE_MS = 24 * 3_600_000;
const tooSoon = (message: string) => codedError(httpStatus.CONFLICT, message, 'MEETUP_TOO_SOON');

const notFound = () => new AppError(httpStatus.NOT_FOUND, 'Meetup not found');

/** What people are told when the time or place moved. */
function changedText(time: boolean, place: boolean, paid: boolean) {
  const what = time && place ? 'time and place' : time ? 'time' : 'place';
  return `The host changed the ${what}. Open the meetup to see it. If it no longer suits you, you can cancel until it starts${paid ? ' and get all your money back' : ''}.`;
}

/**
 * The host edits a meetup that has not started. With people booked the price is fixed, a new time or place gives each
 * of them a full refund until the start, and Makora is informed. Without bookings a new title, time or place is
 * approved again first. A meetup that is not approved waits again after any change. A booked meetup is not moved in its last 24 hours, nor to a start within 24 hours. Sending the same values again changes nothing and tells nobody.
 */
export async function updateMeetup(hostId: string, id: string, patch: TMeetupPatch, now = new Date()) {
  const before = await prisma.meetup.findUnique({ where: { id } });
  if (!before || before.hostId !== hostId) throw notFound();
  await assertMeetupAccess(hostId);
  // Only what really changes is checked, so an old value that a newer rule would refuse does not block an edit.
  if (patch.capacity !== undefined && patch.capacity !== before.capacity) await assertMeetupCapacity(patch.capacity);
  if (patch.priceCents !== undefined && patch.priceCents !== before.priceCents) await assertMeetupPrice(hostId, patch.priceCents);

  const out = await prisma.$transaction(async (tx) => {
    await lockMeetup(tx, id);
    const m = await tx.meetup.findUnique({ where: { id } });
    if (!m) throw notFound();
    if (meetupCancelled(m)) throw new AppError(httpStatus.BAD_REQUEST, 'This meetup is cancelled.');
    if (m.startsAt <= now) throw new AppError(httpStatus.BAD_REQUEST, 'This meetup has already started.');

    const next = {
      title: patch.title ?? m.title,
      description: patch.description === undefined ? m.description : patch.description || null,
      placeText: patch.placeText ?? m.placeText,
      lat: patch.lat === undefined ? m.lat : roundCoord(patch.lat),
      lng: patch.lng === undefined ? m.lng : roundCoord(patch.lng),
      startsAt: patch.startsAt ?? m.startsAt,
      capacity: patch.capacity ?? m.capacity,
      priceCents: patch.priceCents ?? m.priceCents,
    };
    const title = next.title !== m.title;
    const time = next.startsAt.getTime() !== m.startsAt.getTime();
    const moved = next.lat !== m.lat || next.lng !== m.lng;
    const place = moved || next.placeText !== m.placeText;
    const text = title || next.placeText !== m.placeText || next.description !== m.description;
    if (!text && !time && !moved && next.capacity === m.capacity && next.priceCents === m.priceCents) return { meetup: m, people: [] as string[], time, place, informed: null };

    if (time && next.startsAt <= now) throw new AppError(httpStatus.BAD_REQUEST, 'Start time must be in the future.');
    if (text) assertMeetupText(next);
    const taken = await takenSeats(tx, id);
    if (taken > 0 && next.priceCents !== m.priceCents) {
      throw new AppError(httpStatus.CONFLICT, 'People have booked, so the price cannot change.');
    }
    if (next.capacity < m.capacity && next.capacity < taken) throw new AppError(httpStatus.CONFLICT, `${taken} seats are already taken.`);

    if (taken > 0 && (time || place)) {
      const earliest = now.getTime() + NOTICE_MS;
      if (m.startsAt.getTime() < earliest) throw tooSoon('It starts in less than 24 hours. Cancel it if it cannot take place.');
      if (next.startsAt.getTime() < earliest) throw tooSoon('People have booked. Choose a start at least 24 hours from now.');
    }

    const review = (title || time || place) && taken === 0;
    const tellPeople = (time || place) && taken > 0;
    const seats = { meetupId: id, paymentStatus: { in: TAKEN_STATUSES } };
    const people = tellPeople ? await tx.meetupRsvp.findMany({ where: seats, select: { userId: true } }) : [];
    // The right to a full refund is saved with the change, so nobody can be told without having it.
    if (tellPeople) await tx.meetupRsvp.updateMany({ where: seats, data: { changedAt: now } });
    const meetup = await tx.meetup.update({
      where: { id },
      data: {
        ...next,
        ...(review ? { approved: false } : {}),
        ...(tellPeople ? { changedAt: now } : {}),
        // A new time gets its own reminder.
        ...(time ? { reminderAt: null } : {}),
      },
    });
    if (moved && next.lat != null && next.lng != null) {
      await tx.$executeRaw`UPDATE "meetups" SET "location" = ST_SetSRID(ST_MakePoint(${next.lng}, ${next.lat}), 4326)::geography WHERE "id" = ${id}`;
    }
    // Read under the lock, so a rejection that came in meanwhile counts. Any change may answer the reason, also the price.
    if (!m.approved && (await wasRejected(id, tx))) {
      await tx.auditLog.create({ data: { at: new Date(), adminId: null, action: SENT_AGAIN, target: `meetup:${id}`, meta: { userId: hostId } } });
    }
    let informed: string | null = null;
    if ((title || time || place) && taken > 0) {
      const facts = (x: typeof next) => ({ title: x.title, startsAt: x.startsAt.toISOString(), placeText: x.placeText, lat: x.lat, lng: x.lng });
      const meta = { userId: hostId, booked: taken, before: facts(m), after: facts(next) } satisfies Prisma.InputJsonObject;
      await tx.auditLog.create({ data: { adminId: null, action: 'MEETUP_CHANGED_BY_HOST', target: `meetup:${id}`, meta } });
      informed = [
        `The host changed a meetup that ${taken} ${taken === 1 ? 'person has' : 'people have'} booked. It stays approved. Cancel it in the admin if it is not right.`,
        `Before: ${m.title}, ${m.startsAt.toISOString()}, ${m.placeText}`,
        `Now: ${next.title}, ${next.startsAt.toISOString()}, ${next.placeText}`,
        `Meetup: ${id}`,
      ].join('\n');
    }
    return { meetup, people: people.map((p) => p.userId), time, place, informed };
  });

  const payload = { meetupId: id, startsAt: out.meetup.startsAt, changed: [...(out.time ? ['time'] : []), ...(out.place ? ['place'] : [])] };
  for (const userId of out.people) tell(userId, 'meetup.changed', payload, `${out.meetup.title} has changed`, changedText(out.time, out.place, out.meetup.priceCents > 0));
  if (out.informed) {
    void sendEmail({ to: config.support_email, subject: 'A booked meetup was changed', text: out.informed })
      .catch((err) => logger.warn({ err, meetupId: id }, 'email about a changed meetup failed'));
  }
  return out.meetup;
}
