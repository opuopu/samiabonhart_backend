import { Expo, ExpoPushMessage } from 'expo-server-sdk';
import { sendEmail } from './email';
import { logger } from './logger';
import { prisma } from './prisma';
import { emitToRoom, userRoom } from '../realtime/io';

/** Types the user cannot turn off (NOTIF-02: safety and payment). */
export const MANDATORY_PREFIXES = ['safety.', 'payment.', 'payout.', 'policy.', 'verification.', 'access.'];

export type NotifyOptions = {
  title: string;
  body: string;
  /** Skip the email channel (e.g. chat messages). Default: push + in-app only for chat. */
  email?: boolean;
  push?: boolean;
  /** Time-critical push: default sound and high priority. */
  urgent?: boolean;
  /** Push services drop the message after this time (e.g. the request deadline). */
  expiresAt?: Date;
};

type Prefs = { push?: boolean; email?: boolean; muted?: string[] };

export const isMandatory = (type: string) => MANDATORY_PREFIXES.some((p) => type.startsWith(p));

export function channelsFor(prefs: Prefs, type: string, opts: NotifyOptions) {
  const mandatory = isMandatory(type);
  const muted = (prefs.muted ?? []).includes(type);
  const allowed = mandatory || !muted;
  return {
    push: allowed && (opts.push ?? true) && (mandatory || prefs.push !== false),
    email: allowed && (opts.email ?? !type.startsWith('chat.')) && (mandatory || prefs.email !== false),
  };
}

/** Delivery options of the push message. */
export const pushDelivery = (opts: NotifyOptions): Pick<ExpoPushMessage, 'sound' | 'priority' | 'expiration'> => ({
  ...(opts.urgent ? { sound: 'default' as const, priority: 'high' as const } : {}),
  ...(opts.expiresAt ? { expiration: Math.floor(opts.expiresAt.getTime() / 1000) } : {}),
});

const expo = new Expo();

/** Save an in-app notification, then send push and email according to the user's prefs. */
export async function notify(
  userId: string, type: string, payload: Record<string, unknown>, opts: NotifyOptions,
) {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { email: true, notificationPrefs: true, devices: { select: { pushToken: true } } },
  });
  if (!user) return null;

  const row = await prisma.notification.create({
    data: { userId, type, payload: { ...payload, title: opts.title, body: opts.body } },
  });
  emitToRoom(userRoom(userId), 'notification:new', row);

  const ch = channelsFor((user.notificationPrefs ?? {}) as Prefs, type, opts);

  if (ch.push) {
    const messages: ExpoPushMessage[] = user.devices
      .map((d) => d.pushToken)
      .filter((t) => Expo.isExpoPushToken(t))
      .map((to) => ({ to, title: opts.title, body: opts.body, data: { type, ...payload }, ...pushDelivery(opts) }));
    try {
      for (const chunk of expo.chunkPushNotifications(messages)) {
        await expo.sendPushNotificationsAsync(chunk);
      }
    } catch (err) {
      logger.warn({ err }, 'push failed');
    }
  }

  if (ch.email) {
    try {
      await sendEmail({ to: user.email, subject: opts.title, text: opts.body });
    } catch (err) {
      logger.warn({ err }, 'email failed');
    }
  }
  return row;
}
