import { prisma } from '../lib/prisma';
import { ruleNumber } from '../lib/ruleNumber';
import { tell } from '../lib/tell';

const HOUR_MS = 60 * 60 * 1000;
const BATCH = 100;

/**
 * Meetup start reminder MEETUP_REMINDER_HOURS before the start, to the host and everyone going
 * (free or paid seat) (ADR-0016). reminderAt on the meetup is claimed first, so it is sent once.
 */
export async function runMeetupReminders(now: Date = new Date()): Promise<number> {
  const hours = await ruleNumber('MEETUP_REMINDER_HOURS');
  const due = await prisma.meetup.findMany({
    where: { approved: true, cancelledAt: null, reminderAt: null, startsAt: { gt: now, lte: new Date(now.getTime() + hours * HOUR_MS) } },
    select: { id: true, hostId: true, title: true, startsAt: true, placeText: true },
    take: BATCH,
  });
  let sent = 0;
  for (const m of due) {
    const claimed = await prisma.meetup.updateMany({ where: { id: m.id, reminderAt: null }, data: { reminderAt: now } });
    if (claimed.count === 0) continue;
    const going = await prisma.meetupRsvp.findMany({
      where: { meetupId: m.id, paymentStatus: { in: ['FREE', 'PAID'] } },
      select: { userId: true },
    });
    const payload = { meetupId: m.id, startsAt: m.startsAt };
    for (const userId of new Set([m.hostId, ...going.map((r) => r.userId)])) {
      tell(userId, 'meetup.reminder', payload, 'Your meetup starts soon', `${m.title} starts soon at ${m.placeText}.`, { email: false });
      sent++;
    }
  }
  return sent;
}

/** The same reminder for a workshop, with the same hours: to the host and everyone with a seat, once each. */
export async function runWorkshopReminders(now: Date = new Date()): Promise<number> {
  const hours = await ruleNumber('MEETUP_REMINDER_HOURS');
  const due = await prisma.workshop.findMany({
    where: { cancelledAt: null, reminderAt: null, startsAt: { gt: now, lte: new Date(now.getTime() + hours * HOUR_MS) } },
    select: { id: true, hostId: true, title: true, startsAt: true, placeText: true },
    take: BATCH,
  });
  let sent = 0;
  for (const w of due) {
    const claimed = await prisma.workshop.updateMany({ where: { id: w.id, reminderAt: null }, data: { reminderAt: now } });
    if (claimed.count === 0) continue;
    const seats = await prisma.workshopEnrolment.findMany({ where: { workshopId: w.id, paymentStatus: { in: ['FREE', 'PAID'] } }, select: { userId: true } });
    const payload = { workshopId: w.id, startsAt: w.startsAt };
    for (const userId of new Set([w.hostId, ...seats.map((r) => r.userId)])) {
      tell(userId, 'workshop.reminder', payload, 'Your workshop starts soon', `${w.title} starts soon at ${w.placeText}.`, { email: false });
      sent++;
    }
  }
  return sent;
}
