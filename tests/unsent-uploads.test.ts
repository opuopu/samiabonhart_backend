import { beforeEach, describe, expect, it, vi } from 'vitest';
import { table } from './booking/fakes';

const h = vi.hoisted(() => ({ db: null as any, remove: vi.fn() }));
vi.mock('../src/lib/prisma', () => ({ prisma: new Proxy({}, { get: (_t, k) => h.db[k] }) }));
vi.mock('../src/modules/Studio/studio.files.storage', () => ({ removeObjects: h.remove }));
vi.mock('@aws-sdk/s3-request-presigner', () => ({ getSignedUrl: async () => 'https://signed.example.test/put' }));

import { runUnsentUploadCleanup } from '../src/jobs/uploadJobs';
import { UploadService } from '../src/modules/Upload/upload.service';
import type { TUploadPurpose } from '../src/modules/Upload/upload.constant';

const HOUR = 3_600_000;
const presign = (purpose: TUploadPurpose, contentType = 'application/pdf') => UploadService.createPresignedUpload('u1', { purpose, contentType, sizeBytes: 1000 });
const PRIVATE = ['chat', 'support', 'report'] as const;

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv('S3_BUCKET', 'media');
  vi.stubEnv('CLAMAV_HOST', '');
  vi.stubEnv('NODE_ENV', 'production');
  h.db = { pendingUpload: table('pendingUpload') };
});

describe('PDF without a virus scanner', () => {
  it.each(PRIVATE)('%s: refused in production, photos go on', async (purpose) => {
    await expect(presign(purpose)).rejects.toMatchObject({ statusCode: 409, code: 'ATTACH_PDF_OFF', message: 'PDF files cannot be sent yet. Send a photo instead.' });
    expect((await presign(purpose, 'image/jpeg')).kind).toBe('image');
  });

  it('works with a scanner, on a local machine, and for a portfolio', async () => {
    expect((await presign('portfolio')).kind).toBe('pdf');
    vi.stubEnv('CLAMAV_HOST', 'clamav');
    expect((await presign('chat')).kind).toBe('pdf');
    vi.stubEnv('CLAMAV_HOST', '');
    vi.stubEnv('NODE_ENV', 'development');
    expect((await presign('chat')).kind).toBe('pdf');
  });
});

describe('uploads nobody sent', () => {
  it('only the three private purposes are noted, and they go after 24 hours', async () => {
    for (const p of [...PRIVATE, 'avatar', 'portfolio', 'delivery'] as const) await presign(p, 'image/jpeg');
    const keys = h.db.pendingUpload.rows.map((r: any) => r.key);
    expect(keys.map((k: string) => k.split('/')[2])).toEqual([...PRIVATE]);
    expect(await runUnsentUploadCleanup(new Date(Date.now() + 23 * HOUR))).toBe(0);
    expect(h.remove).not.toHaveBeenCalled();
    expect(await runUnsentUploadCleanup(new Date(Date.now() + 25 * HOUR))).toBe(3);
    expect(h.remove).toHaveBeenCalledWith(keys);
    expect(h.db.pendingUpload.rows).toHaveLength(0);
  });

  it('keeps the list when storage fails, so the next run tries again', async () => {
    await presign('chat', 'image/jpeg');
    h.remove.mockRejectedValueOnce(new Error('down'));
    await expect(runUnsentUploadCleanup(new Date(Date.now() + 25 * HOUR))).rejects.toThrow('down');
    expect(h.db.pendingUpload.rows).toHaveLength(1);
  });
});
