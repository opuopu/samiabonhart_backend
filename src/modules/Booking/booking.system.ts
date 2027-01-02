import { momentText } from '../../lib/dateText';
import { logger } from '../../lib/logger';
import { prisma } from '../../lib/prisma';
import { emitToRoom, threadRoom } from '../../realtime/io';

/** Texts of the system rows posted into the booking chat (CHAT-03). */
export const SYSTEM_TEXT = {
  onTheWay: 'Your creator is on the way.',
  checkedIn: 'Creator checked in with the code.',
  started: 'Session started.',
  checkInLocked: (tries: number) => `Check-in is locked after ${tries} wrong codes. Contact support from Help in the app.`,
  delivered: 'Work delivered. Review it on the booking screen.',
  changeRequested: 'The client asked for a change. Payment stays on hold until a new version is delivered.',
  redelivered: 'New version delivered. Review it on the booking screen.',
  cancelledByClient: 'Booking cancelled by the client.',
  cancelledByCreator: 'Booking cancelled by the creator.',
  clientNoShow: 'The creator marked the client as a no-show. If this is wrong, contact support from Help in the app.',
  chatLocked: 'This chat is now closed.',
  extensionRequested: (day: string) => `The creator asked for more time to deliver, until ${day}. The client can accept or decline on the booking screen.`,
  extensionAccepted: (day: string) => `More time accepted. Delivery is now due ${day}.`,
  extensionDeclined: 'More time declined. The delivery date stays the same.',
  moreTimeGiven: (day: string) => `The client gave more time. Delivery is now due ${day}.`,
  noDeliveryRefund: 'Nothing was delivered in time. The booking was refunded in full.',
  rescheduleProposed: (when: string) => `New time proposed: ${when}.`,
  rescheduleAccepted: (when: string) => `Booking moved to ${when}.`,
  rescheduleDeclined: 'New time declined. The booking keeps its time.',
  rescheduleCancelled: 'New time request withdrawn.',
} as const;

/** Time in system rows and notices. The app finds it in the text and shows it in the phone's own time. */
export const fmtWhen = momentText;

/** Post system rows after a change is saved. Never fails the action that triggered it. */
export async function systemNote(bookingId: string, ...bodies: string[]) {
  for (const body of bodies) {
    try {
      // Same row as Message.postSystemMessage; kept here so bookings do not load the chat module.
      const message = await prisma.message.create({ data: { bookingId, body, system: true } });
      emitToRoom(threadRoom(bookingId), 'message:new', { ...message, attachments: [] });
    } catch (err) {
      logger.warn({ err, bookingId }, 'system message failed');
    }
  }
}
