import { beforeEach, describe, expect, it, vi } from 'vitest';

// Client cover photo: uploaded with purpose "cover" and saved on PATCH /me only from the user's own folder.

vi.mock('../src/lib/prisma', () => ({
  prisma: { user: { update: vi.fn() }, creatorAccessRedemption: { count: async () => 0 }, creatorProfile: { count: async () => 0 } },
}));
vi.mock('../src/lib/plus', () => ({ isPlus: vi.fn(async () => false) }));
vi.mock('../src/modules/Moderation/moderation.service', () => ({ moderateUploads: vi.fn(), hiddenUrls: vi.fn(async () => new Set()) }));
vi.mock('@aws-sdk/s3-request-presigner', () => ({ getSignedUrl: vi.fn(async () => 'https://signed.example/put') }));

import { prisma } from '../src/lib/prisma';
import { moderateUploads } from '../src/modules/Moderation/moderation.service';
import { ProfileService } from '../src/modules/Profile/profile.service';
import { UploadService } from '../src/modules/Upload/upload.service';

const db = prisma as unknown as { user: { update: ReturnType<typeof vi.fn> } };
const MB = 1024 * 1024;
const own = (id = 'u1', name = '0f8fad5b-d9cb-469f-a165-70867728950e.jpg') => `https://cdn.example.com/users/${id}/cover/${name}`;

beforeEach(() => {
  vi.clearAllMocks();
  process.env.S3_PUBLIC_BASE_URL = 'https://cdn.example.com';
  process.env.S3_BUCKET = 'bucket';
  db.user.update.mockImplementation(async ({ data }: { data: object }) => ({ id: 'u1', genres: [], ...data }));
});

describe('cover upload', () => {
  it('signs a key in the user cover folder', async () => {
    const res = await UploadService.createPresignedUpload('u1', { purpose: 'cover', contentType: 'image/png', sizeBytes: 2 * MB });
    expect(res.key.startsWith('users/u1/cover/')).toBe(true);
  });

  it('accepts images only', async () => {
    await expect(UploadService.createPresignedUpload('u1', { purpose: 'cover', contentType: 'video/mp4', sizeBytes: MB })).rejects.toThrow('Cover must be an image');
  });
});

describe('PATCH /me coverUrl', () => {
  it('saves a cover from the user own cover folder and sends it to moderation', async () => {
    const res = await ProfileService.updateMe('u1', { coverUrl: own() });
    expect(db.user.update.mock.calls[0][0].data).toEqual({ coverUrl: own() });
    expect(res).toMatchObject({ coverUrl: own() });
    expect(moderateUploads).toHaveBeenCalledWith('u1', [own()], 'avatar');
  });

  it("rejects another user's file, another folder and outside links", async () => {
    await expect(ProfileService.updateMe('u1', { coverUrl: own('u2') })).rejects.toThrow('Cover must be uploaded');
    await expect(ProfileService.updateMe('u1', { coverUrl: 'https://cdn.example.com/users/u1/avatar/0f8fad5b-d9cb-469f-a165-70867728950e.jpg' })).rejects.toThrow('Cover must be uploaded');
    await expect(ProfileService.updateMe('u1', { coverUrl: 'https://evil.example/x.jpg' })).rejects.toThrow('Cover must be uploaded');
    expect(db.user.update).not.toHaveBeenCalled();
  });

  it('clears the cover with null', async () => {
    await ProfileService.updateMe('u1', { coverUrl: null });
    expect(db.user.update.mock.calls[0][0].data).toEqual({ coverUrl: null });
  });
});
