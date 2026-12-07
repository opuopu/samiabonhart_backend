/** Chat is open in these statuses (CHAT-01). Other statuses are read-only (CHAT-03). */
export const CHAT_OPEN_STATUSES: string[] = [
  'ACCEPTED', 'ON_THE_WAY', 'STARTED', 'DELIVERED', 'DISPUTED',
];
/** Plus members may message the creator before the request is answered. */
export const PRE_TRIP_STATUSES: string[] = ['REQUESTED'];

export const MAX_MESSAGE_LENGTH = 2000;
export const READ_MARKER_TYPE = 'chat.read';
export const QUICK_REPLIES = ['On my way', 'Running 5 min late', 'Where exactly are you?'];
