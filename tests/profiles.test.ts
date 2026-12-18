import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/lib/prisma', () => ({
  prisma: {
    creatorProfile: { findUnique: vi.fn() },
    portfolioItem: { count: vi.fn(), create: vi.fn(), findUnique: vi.fn(), delete: vi.fn() },
    offer: { findUnique: vi.fn(), update: vi.fn(), delete: vi.fn() },
    booking: { count: vi.fn() },
  },
}));
vi.mock('../src/lib/plus', () => ({ isPlus: vi.fn() }));
vi.mock('../src/lib/businessRules', () => ({
  getBusinessRule: vi.fn(async (key: string) => (key === 'FREE_PORTFOLIO_LIMIT' ? 6 : 1500)),
}));
vi.mock('@aws-sdk/s3-request-presigner', () => ({
  getSignedUrl: vi.fn(async () => 'https://signed.example/put'),
}));

import { isPlus } from '../src/lib/plus';
import { prisma } from '../src/lib/prisma';
import { OfferService } from '../src/modules/Offer/offer.service';
import { PortfolioService } from '../src/modules/Portfolio/portfolio.service';
import { UploadService } from '../src/modules/Upload/upload.service';

const db = prisma as unknown as Record<string, Record<string, ReturnType<typeof vi.fn>>>;
const MB = 1024 * 1024;

beforeEach(() => {
  vi.clearAllMocks();
  process.env.S3_PUBLIC_BASE_URL = 'https://cdn.example.com';
  process.env.S3_BUCKET = 'bucket';
  db.creatorProfile.findUnique.mockResolvedValue({ id: 'c1', userId: 'u1' });
});

describe('upload presign', () => {
  const ok = { purpose: 'portfolio' as const, contentType: 'image/jpeg', sizeBytes: 1 * MB };

  it('returns a signed URL with a key inside the user folder', async () => {
    const res = await UploadService.createPresignedUpload('u1', ok);
    expect(res.key.startsWith('users/u1/portfolio/')).toBe(true);
    expect(res.key.endsWith('.jpg')).toBe(true);
    expect(res.uploadUrl).toBe('https://signed.example/put');
  });

  it('rejects content types outside the allowlist', async () => {
    await expect(UploadService.createPresignedUpload('u1', { ...ok, contentType: 'application/x-msdownload' })).rejects.toThrow('not allowed');
    await expect(UploadService.createPresignedUpload('u1', { ...ok, contentType: 'image/svg+xml' })).rejects.toThrow('not allowed');
  });

  it('rejects oversize and empty files', async () => {
    await expect(UploadService.createPresignedUpload('u1', { ...ok, sizeBytes: 11 * MB })).rejects.toThrow('too large');
    await expect(UploadService.createPresignedUpload('u1', { ...ok, sizeBytes: 0 })).rejects.toThrow('too large');
    await expect(
      UploadService.createPresignedUpload('u1', { purpose: 'avatar', contentType: 'image/png', sizeBytes: 6 * MB }),
    ).rejects.toThrow('too large');
  });

  it('allows a larger video but not for avatars', async () => {
    await expect(
      UploadService.createPresignedUpload('u1', { purpose: 'portfolio', contentType: 'video/mp4', sizeBytes: 100 * MB }),
    ).resolves.toBeTruthy();
    await expect(
      UploadService.createPresignedUpload('u1', { purpose: 'avatar', contentType: 'video/mp4', sizeBytes: 1 * MB }),
    ).rejects.toThrow('image');
  });
});

describe('portfolio limit', () => {
  const mine = { mediaUrl: 'https://cdn.example.com/users/u1/portfolio/a.jpg', kind: 'IMAGE' as const };

  it('blocks a free creator at the limit', async () => {
    vi.mocked(isPlus).mockResolvedValue(false);
    db.portfolioItem.count.mockResolvedValue(6);
    await expect(PortfolioService.add('u1', mine)).rejects.toMatchObject({ statusCode: 403 });
    expect(db.portfolioItem.create).not.toHaveBeenCalled();
  });

  it('lets a free creator add below the limit', async () => {
    vi.mocked(isPlus).mockResolvedValue(false);
    db.portfolioItem.count.mockResolvedValue(5);
    db.portfolioItem.create.mockResolvedValue({ id: 'p1' });
    await expect(PortfolioService.add('u1', mine)).resolves.toEqual({ id: 'p1' });
  });

  it('lets a Plus creator go past the limit', async () => {
    vi.mocked(isPlus).mockResolvedValue(true);
    db.portfolioItem.count.mockResolvedValue(40);
    db.portfolioItem.create.mockResolvedValue({ id: 'p41' });
    await expect(PortfolioService.add('u1', mine)).resolves.toEqual({ id: 'p41' });
  });

  it('rejects media that is not in the user own upload folder', async () => {
    vi.mocked(isPlus).mockResolvedValue(true);
    await expect(
      PortfolioService.add('u1', { mediaUrl: 'https://cdn.example.com/users/u2/portfolio/a.jpg', kind: 'IMAGE' }),
    ).rejects.toMatchObject({ statusCode: 400 });
    await expect(
      PortfolioService.add('u1', { mediaUrl: 'https://evil.example/a.jpg', kind: 'IMAGE' }),
    ).rejects.toMatchObject({ statusCode: 400 });
  });
});

describe('owner-only edits', () => {
  it('forbids deleting another creator portfolio item', async () => {
    db.portfolioItem.findUnique.mockResolvedValue({ id: 'p9', creatorId: 'other' });
    await expect(PortfolioService.remove('u1', 'p9')).rejects.toMatchObject({ statusCode: 403 });
    expect(db.portfolioItem.delete).not.toHaveBeenCalled();
  });

  it('forbids updating or deleting another creator offer', async () => {
    db.offer.findUnique.mockResolvedValue({ id: 'o9', creatorId: 'other' });
    await expect(OfferService.update('u1', 'o9', { title: 'x' })).rejects.toMatchObject({ statusCode: 403 });
    await expect(OfferService.remove('u1', 'o9')).rejects.toMatchObject({ statusCode: 403 });
    expect(db.offer.update).not.toHaveBeenCalled();
    expect(db.offer.delete).not.toHaveBeenCalled();
  });

  it('lets the owner update an offer, and rejects a price under the minimum', async () => {
    db.offer.findUnique.mockResolvedValue({ id: 'o1', creatorId: 'c1' });
    db.offer.update.mockResolvedValue({ id: 'o1' });
    await expect(OfferService.update('u1', 'o1', { priceCents: 5000 })).resolves.toMatchObject({ id: 'o1' });
    await expect(OfferService.update('u1', 'o1', { priceCents: 100 })).rejects.toMatchObject({ statusCode: 400 });
  });

  it('refuses users without a creator profile', async () => {
    db.creatorProfile.findUnique.mockResolvedValue(null);
    await expect(OfferService.listMine('u1')).rejects.toMatchObject({ statusCode: 404 });
  });
});
