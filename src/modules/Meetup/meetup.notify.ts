import { logger } from '../../lib/logger';
import { prisma } from '../../lib/prisma';
import { tell } from '../../lib/tell';

const firstWord = (name: string) => name.trim().split(/\s+/)[0] ?? '';

/** Push to the host when someone is going (free RSVP or paid seat confirmed) (ADR-0016). Never throws. */
export async function tellHostOfRsvp(meetupId: string, guestId: string): Promise<void> {
  try {
    const [m, guest] = await Promise.all([
      prisma.meetup.findUnique({ where: { id: meetupId }, select: { hostId: true, title: true } }),
      prisma.user.findUnique({ where: { id: guestId }, select: { displayName: true, handle: true } }),
    ]);
    if (!m || m.hostId === guestId) return;
    const who = guest ? firstWord(guest.displayName ?? guest.handle) || 'Someone' : 'Someone';
    tell(m.hostId, 'meetup.rsvp', { meetupId, userId: guestId }, 'New RSVP', `${who} is going to ${m.title}.`, { email: false });
  } catch (err) {
    logger.warn({ err, meetupId }, 'meetup rsvp notice failed');
  }
}
