import httpStatus from 'http-status';
import AppError from '../../errors/AppError';
import { checkContact, CONTACT_BLOCKED_MESSAGE } from '../../lib/contactBlocker';
import { getBusinessRule } from '../../lib/businessRules';
import { prisma } from '../../lib/prisma';
import { coverId, PERSON_SELECT, publicPerson } from '../../lib/publicPerson';
import { assertMeetupAccess } from '../Strike/meetupAccess';
import { recordViolation } from '../Strike/violation.service';

const DAY_MS = 24 * 60 * 60 * 1000;

/** Attendees (and the host) only; chat is open until N days after the meetup starts. */
async function access(meetupId: string, userId: string, now: Date) {
  await assertMeetupAccess(userId);
  const m = await prisma.meetup.findUnique({ where: { id: meetupId }, select: { id: true, hostId: true, startsAt: true, approved: true } });
  if (!m || !m.approved) throw new AppError(httpStatus.NOT_FOUND, 'Meetup not found');
  if (m.hostId !== userId) {
    const rsvp = await prisma.meetupRsvp.findUnique({ where: { meetupId_userId: { meetupId, userId } } });
    // Unpaid or refunded seats are not going (COMM-07).
    const going = !!rsvp && rsvp.paymentStatus !== 'PENDING' && rsvp.paymentStatus !== 'REFUNDED';
    if (!going) throw new AppError(httpStatus.FORBIDDEN, 'Only people going to this meetup can use the chat.');
  }
  const days = await getBusinessRule<number>('MEETUP_CHAT_OPEN_DAYS');
  const closesAt = new Date(m.startsAt.getTime() + days * DAY_MS);
  return { closesAt, open: now < closesAt };
}

export async function listChat(meetupId: string, userId: string, now = new Date()) {
  const { closesAt, open } = await access(meetupId, userId, now);
  const rows = await prisma.meetupChatMessage.findMany({
    where: { meetupId }, orderBy: { createdAt: 'asc' }, take: 200,
    select: { id: true, senderId: true, body: true, createdAt: true, sender: { select: PERSON_SELECT } },
  });
  // As in the list of people going: private browsing gives a first name and a photo, and no way to the profile.
  const messages = rows.map(({ sender, ...m }) => {
    const mine = m.senderId === userId;
    const covered = !mine && (sender.privateBrowsing || !!sender.deletedAt);
    return { ...m, senderId: covered ? coverId(meetupId, m.senderId) : m.senderId, sender: publicPerson(sender, mine) };
  });
  return { open, closesAt, messages };
}

export async function sendChat(meetupId: string, userId: string, body: string, now = new Date()) {
  const { open } = await access(meetupId, userId, now);
  if (!open) throw new AppError(httpStatus.FORBIDDEN, 'This chat is closed.');
  if (checkContact(body).blocked) {
    await recordViolation(userId, 'CHAT', checkContact(body).reasons);
    return { sent: false, message: CONTACT_BLOCKED_MESSAGE };
  }
  const msg = await prisma.meetupChatMessage.create({ data: { meetupId, senderId: userId, body } });
  return { sent: true, message: msg };
}

export const MeetupChatService = { listChat, sendChat };
