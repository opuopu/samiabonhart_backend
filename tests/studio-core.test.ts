import { describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  Object.assign(process.env, { JWT_REFRESH_SECRET: 'test-refresh', S3_BUCKET: 'b', S3_ENDPOINT: 'https://s3.test', S3_ACCESS_KEY_ID: 'a', S3_SECRET_ACCESS_KEY: 's' });
});
vi.mock('../src/lib/prisma', () => ({ prisma: {} }));

import { notificationPrefsSchema, STUDIO_TYPES } from '../src/lib/notificationPrefs';
import { channelsFor } from '../src/lib/notify';
import { decryptTaxId, encryptTaxId, taxIdLast4 } from '../src/modules/Studio/studio.crypto';
import { downloadLink, uploadLink } from '../src/modules/Studio/studio.files.storage';
import { cleanFileName, STUDIO_FILE_TYPES } from '../src/modules/Studio/studio.fileTypes';

const box = (brand: string) => Buffer.from(`\0\0\0\x20ftyp${brand}\0\0\0\0`, 'latin1');
const START: Record<string, Buffer> = {
  'image/jpeg': Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
  'image/png': Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  'image/webp': Buffer.from('RIFF\x10\0\0\0WEBPVP8 ', 'latin1'),
  'image/heic': box('heic'),
  'application/pdf': Buffer.from('%PDF-1.4'),
  'application/msword': Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]),
  'video/mp4': box('isom'),
  'video/quicktime': box('qt  '),
};

describe('Studio files', () => {
  it('each type fits its own start and no other', () => {
    for (const [mime, start] of Object.entries(START)) {
      const fits = Object.keys(START).filter((m) => STUDIO_FILE_TYPES[m].fits(start));
      // Some phones write MP4 style files with a .mov name.
      expect(fits, mime).toEqual(mime === 'video/mp4' ? ['video/mp4', 'video/quicktime'] : [mime]);
    }
    for (const t of Object.values(STUDIO_FILE_TYPES)) {
      expect(t.fits(Buffer.alloc(0))).toBe(false);
      expect(t.fits(Buffer.from('<!doctype html>'))).toBe(false);
    }
  });

  it('names end in the real type', () => {
    const pdf = STUDIO_FILE_TYPES['application/pdf'];
    expect(cleanFileName('Brief.PDF', pdf)).toBe('Brief.PDF');
    expect(cleanFileName('a/b\\c\u202efdp.exe', pdf)).toBe('a-b-cfdp.exe.pdf');
    expect(cleanFileName('x'.repeat(300), pdf).length).toBeLessThanOrEqual(200);
  });

  it('upload links sign size, type and single use; documents are forced downloads', async () => {
    const up = new URL((await uploadLink('studio/c/f.pdf', 'application/pdf', 10)).uploadUrl).searchParams;
    expect(up.get('X-Amz-SignedHeaders')).toBe('content-length;content-type;host;if-none-match');
    expect(up.get('X-Amz-Expires')).toBe('300');
    expect(up.has('x-amz-checksum-crc32')).toBe(false);
    const down = new URL(await downloadLink('studio/c/f.docx', { name: 'A "b".docx', mime: 'application/msword', inline: false })).searchParams;
    expect(down.get('X-Amz-Expires')).toBe('300');
    expect(down.get('response-content-disposition')).toMatch(/^attachment; filename="A _b_.docx"/);
  });
});

describe('tax id', () => {
  it('opens only for the creator it was saved for', () => {
    const enc = encryptTaxId('c1', '12-3456789');
    expect(enc).not.toBe(encryptTaxId('c1', '12-3456789'));
    expect(decryptTaxId('c1', enc)).toBe('12-3456789');
    expect(decryptTaxId('c2', enc)).toBeNull();
    expect(taxIdLast4('c1', enc)).toBe('6789');
  });
});

describe('Studio notification settings', () => {
  const ch = (p: object, type = 'studio.invoice_paid') => channelsFor(notificationPrefsSchema.parse(p), type, { title: '', body: '' });

  it('topic, and push or email per type', () => {
    expect(ch({})).toEqual({ push: true, email: true });
    expect(ch({ studio: false })).toEqual({ push: false, email: false });
    expect(ch({ muted: ['studio.invoice_paid'] })).toEqual({ push: false, email: false });
    expect(ch({ muted: ['push:studio.invoice_paid'] })).toEqual({ push: false, email: true });
    expect(ch({ muted: ['email:studio.invoice_paid'] })).toEqual({ push: true, email: false });
    expect(ch({ muted: ['email:studio.invoice_paid'] }, 'studio.contract_signed')).toEqual({ push: true, email: true });
  });

  it('every Studio type can be muted in all forms at once', () => {
    const muted = STUDIO_TYPES.flatMap((t) => [t, `push:${t}`, `email:${t}`]);
    expect(notificationPrefsSchema.safeParse({ muted }).success).toBe(true);
  });

  it('older settings and mandatory messages behave as before', () => {
    expect(ch({ studio: false }, 'booking.accepted')).toEqual({ push: true, email: true });
    expect(ch({ muted: ['booking.accepted'] }, 'booking.accepted')).toEqual({ push: false, email: false });
    expect(ch({ muted: ['push:payment.released', 'email:payment.released'] }, 'payment.released')).toEqual({ push: true, email: true });
  });
});
