import { Expo, ExpoPushMessage } from 'expo-server-sdk';
import { sendEmail } from './email';
import { logger } from './logger';
import { withName } from './noticeNames';
import { isMandatory, TNotificationPrefs, topicOf } from './notificationPrefs';
import { prisma } from './prisma';
import { emitToRoom, userRoom } from '../realtime/io';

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

export function channelsFor(prefs: TNotificationPrefs, type: string, opts: NotifyOptions) {
  const mandatory = isMandatory(type);
  const topic = topicOf(type);
  const muted = (prefs.muted ?? []).includes(type) || (!!topic && prefs[topic] === false);
  const allowed = mandatory || !muted;
  const on = (channel: 'push' | 'email') => mandatory || !(prefs.muted ?? []).includes(`${channel}:${type}`);
  return {
    push: allowed && (opts.push ?? true) && (mandatory || prefs.push !== false) && on('push'),
    email: allowed && (opts.email ?? !type.startsWith('chat.')) && (mandatory || (prefs.email !== false && prefs.emailUpdates !== false)) && on('email'),
  };
}

/** Delivery options of the push message. */
export const pushDelivery = (opts: NotifyOptions): Pick<ExpoPushMessage, 'sound' | 'priority' | 'expiration'> => ({
  ...(opts.urgent ? { sound: 'default' as const, priority: 'high' as const } : {}),
  ...(opts.expiresAt ? { expiration: Math.floor(opts.expiresAt.getTime() / 1000) } : {}),
});

const expo = new Expo();

/**
 * Which side of the booking this person is on, so a tap opens the client or the creator screen. The text then names
 * the other person.
 */
async function forSide(userId: string, type: string, payload: Record<string, unknown>, opts: NotifyOptions) {
  const same = { payload, opts };
  if (typeof payload.bookingId !== 'string' || type.startsWith('chat.')) return same;
  try {
    const b = await prisma.booking.findUnique({ where: { id: payload.bookingId }, select: { clientId: true, client: { select: { displayName: true } }, creator: { select: { displayName: true } } } });
    if (!b) return same;
    const role = b.clientId === userId ? 'client' : 'creator';
    const other = role === 'client' ? b.creator : b.client;
    return { payload: { ...payload, role }, opts: { ...opts, ...withName(opts, role, other?.displayName) } };
  } catch (err) {
    logger.warn({ err, type }, 'notification role lookup failed');
    return same;
  }
}

/** Save an in-app notification, then send push and email according to the user's prefs. */
export async function notify(
  userId: string, type: string, rawPayload: Record<string, unknown>, rawOpts: NotifyOptions,
) {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { email: true, notificationPrefs: true, devices: { select: { pushToken: true } } },
  });
  if (!user) return null;
  const { payload, opts } = await forSide(userId, type, rawPayload, rawOpts);

  const row = await prisma.notification.create({
    data: { userId, type, payload: { ...payload, title: opts.title, body: opts.body } },
  });
  emitToRoom(userRoom(userId), 'notification:new', row);

  const ch = channelsFor((user.notificationPrefs ?? {}) as TNotificationPrefs, type, opts);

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
