const MB = 1024 * 1024;

const PUBLIC_PURPOSE = ['avatar', 'cover', 'portfolio', 'delivery', 'inspiration'] as const;
/** Files for a chat, a help ticket or a report. Never opened through the open /media route. */
export const PRIVATE_PURPOSE = ['chat', 'support', 'report'] as const;
export const UPLOAD_PURPOSE = [...PUBLIC_PURPOSE, ...PRIVATE_PURPOSE] as const;
export const MEDIA_PURPOSE: readonly string[] = PUBLIC_PURPOSE;
export type TUploadPurpose = (typeof UPLOAD_PURPOSE)[number];

/** Allowed content types and the file extension used in the object key. */
export const ALLOWED_TYPES: Record<string, { ext: string; kind: 'image' | 'video' | 'pdf' }> = {
  'image/jpeg': { ext: 'jpg', kind: 'image' },
  'image/png': { ext: 'png', kind: 'image' },
  'image/webp': { ext: 'webp', kind: 'image' },
  'image/heic': { ext: 'heic', kind: 'image' },
  'video/mp4': { ext: 'mp4', kind: 'video' },
  'video/quicktime': { ext: 'mov', kind: 'video' },
  'application/pdf': { ext: 'pdf', kind: 'pdf' }, // portfolio, chat, support and report only
};

export const MAX_SIZE_BYTES = { image: 10 * MB, video: 200 * MB, pdf: 20 * MB, attachment: 10 * MB } as const;
export const AVATAR_MAX_BYTES = 5 * MB;
/** Files in one booking delivery. */
export const DELIVERY_MAX_FILES = 20;
export const PRESIGN_EXPIRES_SECONDS = 300;
/** How long a signed read address works. Long enough to watch a video. */
export const MEDIA_READ_SECONDS = 3600;
