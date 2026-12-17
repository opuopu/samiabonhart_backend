import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  db: {
    user: { findUnique: vi.fn(), update: vi.fn() },
    notification: { create: vi.fn() },
    booking: { findUnique: vi.fn() },
  },
  sendEmail: vi.fn(),
  push: vi.fn(),
}));
vi.mock('../src/lib/prisma', () => ({ prisma: h.db }));
vi.mock('../src/lib/email', () => ({ sendEmail: h.sendEmail }));
vi.mock('../src/realtime/io', () => ({ emitToRoom: vi.fn(), userRoom: (id: string) => id }));
vi.mock('expo-server-sdk', () => ({
  Expo: class {
    static isExpoPushToken = () => true;
    chunkPushNotifications = (m: unknown[]) => [m];
    sendPushNotificationsAsync = h.push;
  },
}));

import { notify } from '../src/lib/notify';
import { setPrefs } from '../src/modules/Notification/notification.service';
import { ProfileValidation } from '../src/modules/Profile/profile.validation';

const prefs = (p: object) =>
  h.db.user.findUnique.mockResolvedValue({ email: 'a@b.co', notificationPrefs: p, devices: [{ pushToken: 'tok' }] });
const send = async (type: string, payload: Record<string, unknown> = {}) => {
  h.push.mockClear();
  h.sendEmail.mockClear();
  await notify('u1', type, payload, { title: 'T', body: 'B' });
  return { push: h.push.mock.calls.length > 0, email: h.sendEmail.mock.calls.length > 0 };
};
const NONE = { push: false, email: false };
const BOTH = { push: true, email: true };
const OFF = { bookings: false, messages: false, reviews: false, meetups: false, promotions: false };

beforeEach(() => {
  vi.clearAllMocks();
  h.db.notification.create.mockImplementation(async ({ data }: any) => ({ id: 'n1', ...data }));
  h.db.booking.findUnique.mockResolvedValue({ clientId: 'u1' });
});

describe('notification toggles', () => {
  it.each([
    ['bookings', 'booking.accepted'], ['messages', 'chat.message'], ['reviews', 'review.new'],
    ['meetups', 'meetup.reminder'], ['promotions', 'discovery.creator_joined'],
  ])('%s off stops %s only, and the in-app row is still saved', async (key, type) => {
    prefs({ [key]: false });
    expect(await send(type)).toEqual(NONE);
    expect(h.db.notification.create).toHaveBeenCalledTimes(1);
    const others = ['booking.accepted', 'review.new', 'meetup.reminder'].filter((t) => t !== type);
    for (const t of others) expect(await send(t)).toEqual(BOTH);
    prefs({});
    expect((await send(type)).push).toBe(true);
  });

  it('safety, payment and account messages are always delivered', async () => {
    const types = ['safety.checkin_locked', 'payment.released', 'payout.sent', 'policy.warning', 'verification.result', 'access.creator_approved', 'account.changed', 'security.alert', 'plus.trial_ending'];
    prefs({ ...OFF, push: false, email: false, muted: types });
    for (const t of types) expect(await send(t)).toEqual(BOTH);
  });

  it('preferences saved in the older shape keep working', async () => {
    prefs({ push: false });
    expect(await send('booking.accepted')).toEqual({ push: false, email: true });
    prefs({ muted: ['review.new'] });
    expect(await send('review.new')).toEqual(NONE);
    expect(await send('review.reply')).toEqual(BOTH);
  });

  it('both endpoints take the same keys and keep the other saved ones', async () => {
    const body = { notificationPrefs: { bookings: false, email: false } };
    expect(ProfileValidation.settings.safeParse({ body }).success).toBe(true);
    expect(ProfileValidation.settings.safeParse({ body: { notificationPrefs: { nope: true } } }).success).toBe(false);
    prefs({ push: false, bookings: false });
    expect(await setPrefs('u1', { messages: false })).toEqual({ push: false, bookings: false, messages: false });
  });
});

describe('role in the payload', () => {
  it('says which side of the booking the person is on; a failed lookup still sends', async () => {
    prefs({});
    await send('booking.expired', { bookingId: 'b1' });
    expect(h.push.mock.calls[0][0][0].data).toEqual({ type: 'booking.expired', bookingId: 'b1', role: 'client' });
    h.db.booking.findUnique.mockResolvedValue({ clientId: 'someone-else' });
    await send('booking.expired', { bookingId: 'b1' });
    expect(h.push.mock.calls[0][0][0].data.role).toBe('creator');
    h.db.booking.findUnique.mockRejectedValue(new Error('db'));
    expect(await send('booking.expired', { bookingId: 'b1' })).toEqual(BOTH);
  });
});
