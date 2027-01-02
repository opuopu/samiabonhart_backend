import { z } from 'zod';

/**
 * The one shape of users.notificationPrefs. The app's toggles are the topics; a missing topic means on.
 * push / email / muted are the older switches and still count for rows that have them.
 * emailUpdates (settings screen "Email updates") off stops every email the user can turn off.
 * muted holds single types: "<type>" mutes push and email, "push:<type>" and "email:<type>" mute one of them.
 * Receipts, sign-in codes and safety, payment and account messages are always sent.
 */
export const NOTIFICATION_TOPICS = ['bookings', 'messages', 'reviews', 'meetups', 'promotions', 'studio'] as const;
export type TNotificationTopic = (typeof NOTIFICATION_TOPICS)[number];

/** Makora Studio messages (ADR-0026). Each can be muted for push and for email on its own. */
export const STUDIO_TYPES = [
  'studio.invoice_viewed', 'studio.invoice_paid', 'studio.invoice_overdue', 'studio.payment_disputed', 'studio.contract_signed',
  'studio.contract_declined', 'studio.booking_request', 'studio.event_reminder', 'studio.plan_ended', 'studio.file_infected',
] as const;

const on = z.boolean().optional();

export const notificationPrefsSchema = z
  .object({
    bookings: on, messages: on, reviews: on, meetups: on, promotions: on, studio: on,
    push: on, email: on, emailUpdates: on,
    muted: z.array(z.string().max(60)).max(50).optional(),
  })
  .strict();

export type TNotificationPrefs = z.infer<typeof notificationPrefsSchema>;

/** Safety, payment and account messages: the user cannot turn these off (NOTIF-02). */
export const MANDATORY_PREFIXES = [
  'safety.', 'payment.', 'payout.', 'policy.', 'verification.', 'access.', 'account.', 'security.',
  'plus.trial_ending', // a charge follows
  'plus.payment_failed',
];

const TOPIC_OF_PREFIX: Record<string, TNotificationTopic> = {
  booking: 'bookings', chat: 'messages', chat_offer: 'messages', review: 'reviews', meetup: 'meetups', workshop: 'meetups', discovery: 'promotions', perk: 'promotions', promo: 'promotions', studio: 'studio',
};

export const isMandatory = (type: string) => MANDATORY_PREFIXES.some((p) => type.startsWith(p));

/** The toggle that controls a type. Types without one (support replies, credit expiry) have no toggle. */
export const topicOf = (type: string): TNotificationTopic | undefined => TOPIC_OF_PREFIX[type.split('.')[0]];
