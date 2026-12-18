import { afterEach, describe, expect, it, vi } from 'vitest';
import { publicUrlFor, signedReadUrl, UploadService } from '../src/modules/Upload/upload.service';

const storage = () => {
  vi.stubEnv('S3_ENDPOINT', 'https://storage.example.test');
  vi.stubEnv('S3_BUCKET', 'media');
  vi.stubEnv('S3_REGION', 'us-east-1');
  vi.stubEnv('S3_ACCESS_KEY_ID', 'id');
  vi.stubEnv('S3_SECRET_ACCESS_KEY', 'secret');
};

describe('storage addresses', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('signs uploads with the bucket in the path, not as a subdomain', async () => {
    storage();
    const r = await UploadService.createPresignedUpload('u1', { purpose: 'avatar', contentType: 'image/png', sizeBytes: 10 });
    const url = new URL(r.uploadUrl);
    expect(url.host).toBe('storage.example.test');
    expect(url.pathname).toBe(`/media/${r.key}`);
  });

  it('signs reads only for file names we make', async () => {
    storage();
    const id = '0b7c1c1e-1111-4222-8333-123456789abc';
    const key = `users/${id}/portfolio/${id}.jpg`;
    const url = new URL((await signedReadUrl(key)) as string);
    expect(url.pathname).toBe(`/media/${key}`);
    expect(url.searchParams.get('X-Amz-Signature')).toBeTruthy();
    for (const bad of [`users/${id}/other/${id}.jpg`, `users/${id}/portfolio/../../x.jpg`, `users/${id}/portfolio/${id}.exe`, 'secret.txt'])
      expect(await signedReadUrl(bad)).toBeNull();
  });

  it('uses the public address when set, else our media route', () => {
    storage();
    vi.stubEnv('S3_PUBLIC_BASE_URL', '');
    vi.stubEnv('API_PUBLIC_URL', 'https://api.example.test');
    expect(publicUrlFor('users/u1/a.png')).toBe('https://api.example.test/api/v1/media/users/u1/a.png');
    vi.stubEnv('S3_PUBLIC_BASE_URL', 'https://cdn.example.test/');
    expect(publicUrlFor('users/u1/a.png')).toBe('https://cdn.example.test/users/u1/a.png');
  });
});
