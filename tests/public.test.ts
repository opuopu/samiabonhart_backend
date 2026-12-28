import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/lib/prisma', () => ({
  prisma: {
    user: { findFirst: vi.fn(), findMany: vi.fn(), count: vi.fn(), findUnique: vi.fn(), update: vi.fn() },
    city: { findMany: vi.fn() },
  },
}));
vi.mock('../src/lib/plus', () => ({ isPlus: vi.fn(async () => false) }));

import { prisma } from '../src/lib/prisma';
import { ProfileService } from '../src/modules/Profile/profile.service';
import { ProfileValidation } from '../src/modules/Profile/profile.validation';
import { PublicService, slugify } from '../src/modules/Public/public.service';

const db = prisma as unknown as Record<string, Record<string, ReturnType<typeof vi.fn>>>;

const row = {
  handle: 'mia',
  displayName: 'Mia',
  avatarUrl: 'https://cdn.example.com/a.jpg',
  bio: 'user bio',
  homeCity: 'Lisbon',
  lat: 38.7,
  lng: -9.1,
  email: 'mia@example.com',
  creator: { displayName: 'Mia R', bio: 'I shoot', city: 'Lisbon', skills: ['photo'], ratingSum: 19, ratingCount: 4, completedCount: 12 },
};

beforeEach(() => vi.clearAllMocks());

describe('public creator', () => {
  it('filters to live, publicProfile users', async () => {
    db.user.findFirst.mockResolvedValue(row);
    await PublicService.getCreator('MIA');
    const arg = db.user.findFirst.mock.calls[0][0];
    expect(arg.where.handle).toBe('mia');
    expect(arg.where.publicProfile).toBe(true);
    expect(arg.where.creator.is).toEqual({ status: 'APPROVED', idStatus: 'VERIFIED', payoutReady: true, marketOpen: true });
    expect(arg.select.lat).toBeUndefined();
    expect(arg.select.email).toBeUndefined();
  });

  it('returns only the allowed fields', async () => {
    db.user.findFirst.mockResolvedValue(row);
    const res = await PublicService.getCreator('mia');
    expect(Object.keys(res).sort()).toEqual(['bio', 'city', 'gear', 'gearCamera', 'gearCameraOther', 'gearCameras', 'gearModel', 'handle', 'name', 'photo', 'rating', 'sessionCount', 'tags']);
    expect(res.rating).toBe(4.8);
    expect(res.sessionCount).toBe(12);
    expect(JSON.stringify(res)).not.toContain('mia@example.com');
  });

  it('404s when the creator is hidden or unknown', async () => {
    db.user.findFirst.mockResolvedValue(null);
    await expect(PublicService.getCreator('nobody')).rejects.toThrow('Profile not found');
  });
});

describe('public cities', () => {
  it('slugifies names', () => expect(slugify('São Paulo')).toBe('sao-paulo'));

  it('lists active cities with counts', async () => {
    db.city.findMany.mockResolvedValue([{ name: 'Lisbon', country: 'PT' }]);
    db.user.count.mockResolvedValue(3);
    const res = await PublicService.listCities();
    expect(db.city.findMany.mock.calls[0][0].where).toEqual({ active: true });
    expect(res).toEqual([{ name: 'Lisbon', slug: 'lisbon', country: 'PT', creatorCount: 3 }]);
  });

  it('returns a city with public creators only', async () => {
    db.city.findMany.mockResolvedValue([{ name: 'Lisbon', country: 'PT' }]);
    db.user.count.mockResolvedValue(1);
    db.user.findMany.mockResolvedValue([row]);
    const res = await PublicService.getCity('lisbon');
    expect(res.creatorCount).toBe(1);
    expect(db.user.findMany.mock.calls[0][0].where.publicProfile).toBe(true);
    expect(res.creators[0]).not.toHaveProperty('lat');
  });

  it('404s for an unknown or inactive city', async () => {
    db.city.findMany.mockResolvedValue([]);
    await expect(PublicService.getCity('atlantis')).rejects.toThrow('City not found');
  });
});

describe('show my profile on the web', () => {
  it('validation accepts publicProfile', () => {
    expect(ProfileValidation.settings.shape.body.safeParse({ publicProfile: true }).success).toBe(true);
    expect(ProfileValidation.settings.shape.body.safeParse({ publicProfile: 'yes' }).success).toBe(false);
  });

  it('updates publicProfile for the caller', async () => {
    db.user.update.mockResolvedValue({ privateBrowsing: false, publicProfile: true, notificationPrefs: {} });
    const res = await ProfileService.updateSettings('u1', { publicProfile: true });
    expect(db.user.update.mock.calls[0][0].where).toEqual({ id: 'u1' });
    expect(db.user.update.mock.calls[0][0].data).toEqual({ publicProfile: true });
    expect(res.publicProfile).toBe(true);
  });
});
