import type { BookingStatus } from '../../../generated/prisma/client';

/** Chat is open in these statuses (CHAT-01). Other statuses are read-only (CHAT-03). */
export const CHAT_OPEN_STATUSES: string[] = [
  'ACCEPTED', 'ON_THE_WAY', 'STARTED', 'DELIVERED', 'CHANGES_REQUESTED', 'DISPUTED',
];
/** Plus members may message the creator before the request is answered. */
export const PRE_TRIP_STATUSES: string[] = ['REQUESTED'];

export const MAX_MESSAGE_LENGTH = 2000;
export const QUICK_REPLIES = ['On my way', 'Running 5 min late', 'Where exactly are you?'];

/** Message ahead (Plus): new creators a client may open a pre-booking chat with per rolling 24 hours. */
export const MESSAGE_AHEAD_DAILY_LIMIT = 5;
/** Booking statuses a pre-booking conversation hands over to (the booking chat). */
export const LINKABLE_BOOKING_STATUSES = [...PRE_TRIP_STATUSES, ...CHAT_OPEN_STATUSES] as BookingStatus[];
