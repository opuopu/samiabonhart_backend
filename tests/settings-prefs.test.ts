import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  db: {
    user: { findUnique: vi.fn(), findFirst: vi.fn(), update: vi.fn() },
    notification: { create: vi.fn() },
    booking: { findUnique: vi.fn(), count: vi.fn() },
    block: { findFirst: vi.fn() },
  },
  sendEmail: vi.fn(),
  push: vi.fn(),
  isPlus: vi.fn(),
  rule: vi.fn(),
}));
vi.mock('../src/lib/prisma', () => ({ prisma: h.db }));
vi.mock('../src/lib/email', () => ({ sendEmail: h.sendEmail }));
vi.mock('../src/lib/plus', () => ({ isPlus: h.isPlus }));
vi.mock('../src/lib/businessRules', () => ({ getBusinessRule: h.rule }));
vi.mock('../src/realtime/io', () => ({ emitToRoom: vi.fn(), userRoom: (id: string) => id }));
vi.mock('../src/modules/ProfileView/profileView.service', () => ({ ProfileViewService: { record: vi.fn() } }));
vi.mock('../src/modules/Moderation/moderation.service', () => ({
  visibleUrl: async (u: string | null) => u,
  hiddenUrls: async () => new Set(),
  moderateUploads: vi.fn(),
}));
vi.mock('../src/modules/Offer/offer.view', async (orig) => ({ ...(await orig<object>()), offersFor: async () => [] }));
vi.mock('expo-server-sdk', () => ({
  Expo: class {
    static isExpoPushToken = () => true;
    chunkPushNotifications = (m: unknown[]) => [m];
    sendPushNotificationsAsync = h.push;
  },
}));

import { notify } from '../src/lib/notify';
import { areaVisible, creatorVisibleSql } from '../src/lib/mapVisibility';
import { DiscoveryService, eligible } from '../src/modules/Discovery/discovery.service';
import { ProfileService } from '../src/modules/Profile/profile.service';
import { ProfileValidation } from '../src/modules/Profile/profile.validation';

const sqlText = (s: { strings: readonly string[] }) => s.strings.join('?');

beforeEach(() => {
  vi.clearAllMocks();
  h.db.notification.create.mockImplementation(async ({ data }: any) => ({ id: 'n1', ...data }));
  h.db.booking.findUnique.mockResolvedValue({ clientId: 'u1' });
  h.db.block.findFirst.mockResolvedValue(null);
  h.db.booking.count.mockResolvedValue(0);
  h.isPlus.mockResolvedValue(false);
  h.rule.mockResolvedValue(30);
});

describe('notification settings', () => {
  const prefs = (p: object) =>
    h.db.user.findUnique.mockResolvedValue({ email: 'a@b.co', notificationPrefs: p, devices: [{ pushToken: 'tok' }] });
  const send = async (type: string) => {
    h.push.mockClear();
    h.sendEmail.mockClear();
    await notify('u1', type, {}, { title: 'T', body: 'B' });
    return { push: h.push.mock.calls.length > 0, email: h.sendEmail.mock.calls.length > 0 };
  };

  it('Email updates off stops optional emails but keeps push', async () => {
    prefs({ emailUpdates: false });
    expect(await send('booking.accepted')).toEqual({ push: true, email: false });
    expect(await send('discovery.creator_joined')).toEqual({ push: true, email: false });
  });

  it('Email updates off never stops payment, account or security emails', async () => {
    prefs({ emailUpdates: false, promotions: false, bookings: false });
    for (const t of ['payment.released', 'payout.sent', 'account.changed', 'security.alert', 'safety.checkin_locked']) {
      expect(await send(t)).toEqual({ push: true, email: true });
    }
  });

  it('Offers and perks off stops marketing on every channel', async () => {
    prefs({ promotions: false });
    expect(await send('discovery.creator_joined')).toEqual({ push: false, email: false });
    expect(await send('perk.new')).toEqual({ push: false, email: false });
    expect(await send('booking.accepted')).toEqual({ push: true, email: true });
  });

  it('the settings body takes the new keys and only English', () => {
    const ok = (body: object) => ProfileValidation.settings.safeParse({ body }).success;
    expect(ok({ notificationPrefs: { emailUpdates: false }, mapVisibility: 'BOOKED', distanceUnit: 'KM', language: 'en' })).toBe(true);
    expect(ok({ language: 'fr' })).toBe(false);
    expect(ok({ mapVisibility: 'FRIENDS' })).toBe(false);
    expect(ok({ distanceUnit: 'ft' })).toBe(false);
  });
});

describe('map visibility', () => {
  it('Discover only lists creators the viewer may see', () => {
    const all = eligible('viewer-1').map(sqlText).join(' AND ');
    expect(all).toContain(`"mapVisibility" = 'EVERYONE'`);
    expect(all).toContain(`"mapVisibility" = 'BOOKED'`);
    const vis = creatorVisibleSql('viewer-1');
    expect(vis.values).toContain('viewer-1');
    expect(sqlText(vis)).toContain('"acceptedAt" IS NOT NULL');
  });

  it('Everyone, Nobody and Booked decide who sees the area', async () => {
    expect(await areaVisible('a', 'b', 'EVERYONE')).toBe(true);
    expect(await areaVisible('a', 'b', 'NOBODY')).toBe(false);
    expect(await areaVisible('b', 'b', 'NOBODY')).toBe(true);
    expect(await areaVisible('a', 'b', 'BOOKED')).toBe(false);
    h.db.booking.count.mockResolvedValue(1);
    expect(await areaVisible('a', 'b', 'BOOKED')).toBe(true);
    const where = h.db.booking.count.mock.calls[0][0].where;
    expect(where.acceptedAt).toEqual({ not: null });
  });

  it('a client who picked Nobody shows no city to creators', async () => {
    const client = { id: 'c1', handle: 'cli', displayName: 'C', avatarUrl: null, bio: '', homeCity: 'Austin', blueCheck: false, deletedAt: null, suspendedAt: null, creator: null };
    h.db.user.findUnique.mockResolvedValue({ ...client, mapVisibility: 'NOBODY' });
    const hidden = await ProfileService.getPublicByHandle('creator-1', 'cli');
    expect(hidden.homeCity).toBeNull();
    expect(hidden).not.toHaveProperty('mapVisibility');
    h.db.user.findUnique.mockResolvedValue({ ...client, mapVisibility: 'BOOKED' });
    h.db.booking.count.mockResolvedValue(1);
    expect((await ProfileService.getPublicByHandle('creator-1', 'cli')).homeCity).toBe('Austin');
  });

  it('a creator who picked Nobody shows no distance on the profile', async () => {
    h.db.user.findFirst.mockResolvedValue({
      id: 'cr1', handle: 'cr', displayName: 'Cr', avatarUrl: null, blueCheck: false, lat: 40, lng: -70, mapVisibility: 'NOBODY',
      creator: { id: 'cp1', displayName: 'Cr', bio: '', city: null, skills: [], languages: [], profileStyle: null, level: null, online: false, availableUntil: null, genres: [], gearCamera: null, gearModel: null, gear: [], ratingSum: 0, ratingCount: 0, completedCount: 0, trusted: false, offers: [] },
    });
    h.db.user.findUnique.mockResolvedValue({ lat: 30, lng: -97 }); // far away: would be a 402 for free users
    const c = await DiscoveryService.getCreator('viewer-1', 'cr1');
    expect(c.distanceMi).toBeNull();
  });
});
