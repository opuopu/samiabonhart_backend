import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock('../src/lib/prisma', () => ({
  prisma: {
    portfolioItem: { count: vi.fn(async () => 0), create: m.create },
    creatorProfile: { findUnique: vi.fn(async () => ({ id: 'cp1' })) },
  },
}));
vi.mock('../src/lib/plus', () => ({ isPlus: vi.fn(async () => true) }));
vi.mock('../src/modules/Moderation/moderation.service', () => ({ visibleOnly: vi.fn(), moderateUploads: vi.fn() }));

import { PortfolioService } from '../src/modules/Portfolio/portfolio.service';
import { PortfolioValidation } from '../src/modules/Portfolio/portfolio.validation';
import { publicUrlFor, UploadService } from '../src/modules/Upload/upload.service';

const MB = 1024 * 1024;
const id = '0b7c1c1e-1111-4222-8333-123456789abc';
const url = (user: string, ext: string) => publicUrlFor(`users/${user}/portfolio/${id}.${ext}`);
const presign = (purpose: 'avatar' | 'cover' | 'portfolio' | 'delivery' | 'inspiration', sizeBytes = MB) =>
  UploadService.createPresignedUpload(id, { purpose, contentType: 'application/pdf', sizeBytes });

beforeEach(() => {
  vi.clearAllMocks();
  m.create.mockImplementation(async ({ data }) => data);
  vi.stubEnv('S3_ENDPOINT', 'https://storage.example.test');
  vi.stubEnv('S3_BUCKET', 'media');
  vi.stubEnv('S3_ACCESS_KEY_ID', 'id');
  vi.stubEnv('S3_SECRET_ACCESS_KEY', 'secret');
});
afterEach(() => vi.unstubAllEnvs());

describe('PDF uploads', () => {
  it('signs a PDF for the portfolio, up to 20 MB', async () => {
    const r = await presign('portfolio', 20 * MB);
    expect(r).toMatchObject({ kind: 'pdf', headers: { 'Content-Type': 'application/pdf' } });
    expect(r.key).toMatch(/\/portfolio\/[0-9a-f-]{36}\.pdf$/);
    await expect(presign('portfolio', 20 * MB + 1)).rejects.toMatchObject({ statusCode: 400 });
  });

  it.each(['avatar', 'cover', 'delivery', 'inspiration'] as const)('refuses a PDF as %s', async (purpose) => {
    await expect(presign(purpose)).rejects.toMatchObject({ statusCode: 400 });
  });
});

describe('PDF portfolio items', () => {
  it('saves an own PDF', async () => {
    expect(PortfolioValidation.add.safeParse({ body: { mediaUrl: 'https://x.test/a.pdf', kind: 'PDF' } }).success).toBe(true);
    await expect(PortfolioService.add('u1', { mediaUrl: url('u1', 'pdf'), kind: 'PDF' })).resolves.toMatchObject({ kind: 'PDF' });
  });

  it("refuses someone else's file and a kind that does not match", async () => {
    await expect(PortfolioService.add('u1', { mediaUrl: url('u2', 'pdf'), kind: 'PDF' })).rejects.toMatchObject({ statusCode: 400 });
    await expect(PortfolioService.add('u1', { mediaUrl: url('u1', 'jpg'), kind: 'PDF' })).rejects.toMatchObject({ statusCode: 400 });
    await expect(PortfolioService.add('u1', { mediaUrl: url('u1', 'pdf'), kind: 'IMAGE' })).rejects.toMatchObject({ statusCode: 400 });
    expect(m.create).not.toHaveBeenCalled();
  });
});
