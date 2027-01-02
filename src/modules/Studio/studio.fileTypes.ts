import { Buffer } from 'buffer';

const MB = 1024 * 1024;
export const STUDIO_FILE_MAX_BYTES = 50 * MB;
export const STUDIO_VIDEO_MAX_BYTES = 500 * MB;
export const STUDIO_FILE_URL_SECONDS = 300;
/** One piece of a large upload. Storage takes 5 MB at least, and the same size for all but the last. */
export const STUDIO_PART_BYTES = 8 * MB;
/** Longer than a single link: a phone sends many parts one after another. */
export const STUDIO_PART_URL_SECONDS = 3600;
/** Logos are drawn into PDFs, and the PDF library reads only these two. */
export const LOGO_TYPES = ['image/jpeg', 'image/png'];
export const LOGO_MAX_BYTES = 5 * MB;
/** Enough of the start of a file to tell what it is. */
export const SNIFF_BYTES = 64;

const ascii = (b: Buffer, from: number, to: number) => b.subarray(from, to).toString('latin1');
const starts = (b: Buffer, ...bytes: number[]) => b.length >= bytes.length && bytes.every((x, i) => b[i] === x);

/** HEIC, MP4 and MOV share one container; the brand at byte 8 says which one it is. */
const HEIF_BRANDS = ['heic', 'heix', 'heim', 'heis', 'hevc', 'hevx', 'mif1', 'msf1', 'avif', 'avis'];
const HEIC_BRANDS = HEIF_BRANDS.filter((x) => !x.startsWith('avi'));
const brand = (b: Buffer) => (ascii(b, 4, 8) === 'ftyp' ? ascii(b, 8, 12) : null);
const isZip = (b: Buffer) => starts(b, 0x50, 0x4b, 0x03, 0x04);

export type TStudioFileType = { ext: string; names: string[]; kind: 'image' | 'video' | 'pdf' | 'document'; maxBytes: number; fits: (b: Buffer) => boolean };

export const STUDIO_FILE_TYPES: Record<string, TStudioFileType> = {
  'image/jpeg': { ext: 'jpg', names: ['jpg', 'jpeg'], kind: 'image', maxBytes: STUDIO_FILE_MAX_BYTES, fits: (b) => starts(b, 0xff, 0xd8, 0xff) },
  'image/png': { ext: 'png', names: ['png'], kind: 'image', maxBytes: STUDIO_FILE_MAX_BYTES, fits: (b) => starts(b, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a) },
  'image/webp': { ext: 'webp', names: ['webp'], kind: 'image', maxBytes: STUDIO_FILE_MAX_BYTES, fits: (b) => ascii(b, 0, 4) === 'RIFF' && ascii(b, 8, 12) === 'WEBP' },
  'image/heic': { ext: 'heic', names: ['heic'], kind: 'image', maxBytes: STUDIO_FILE_MAX_BYTES, fits: (b) => HEIC_BRANDS.includes(brand(b) ?? '') },
  'application/pdf': { ext: 'pdf', names: ['pdf'], kind: 'pdf', maxBytes: STUDIO_FILE_MAX_BYTES, fits: (b) => ascii(b, 0, 5) === '%PDF-' },
  'application/msword': {
    ext: 'doc', names: ['doc'], kind: 'document', maxBytes: STUDIO_FILE_MAX_BYTES, fits: (b) => starts(b, 0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1),
  },
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': { ext: 'docx', names: ['docx'], kind: 'document', maxBytes: STUDIO_FILE_MAX_BYTES, fits: isZip },
  'application/vnd.apple.pages': { ext: 'pages', names: ['pages'], kind: 'document', maxBytes: STUDIO_FILE_MAX_BYTES, fits: isZip },
  'video/mp4': {
    ext: 'mp4', names: ['mp4', 'm4v'], kind: 'video', maxBytes: STUDIO_VIDEO_MAX_BYTES,
    fits: (b) => brand(b) !== null && ![...HEIF_BRANDS, 'qt  '].includes(brand(b) as string),
  },
  'video/quicktime': {
    ext: 'mov', names: ['mov', 'qt'], kind: 'video', maxBytes: STUDIO_VIDEO_MAX_BYTES,
    fits: (b) => (brand(b) !== null ? !HEIF_BRANDS.includes(brand(b) as string) : ['moov', 'mdat', 'wide', 'free', 'skip'].includes(ascii(b, 4, 8))),
  },
};

/** A tidy name that always ends in the real type, so "offer.exe" sent as a PDF is saved as "offer.exe.pdf". */
export function cleanFileName(name: string, type: TStudioFileType): string {
  const base = name
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '')
    .replace(/[\\/]/g, '-')
    .trim();
  const ext = /\.([a-z0-9]+)$/i.exec(base)?.[1].toLowerCase();
  if (ext && type.names.includes(ext) && base.length <= 200) return base;
  return `${base.slice(0, 190) || 'file'}.${type.ext}`;
}
