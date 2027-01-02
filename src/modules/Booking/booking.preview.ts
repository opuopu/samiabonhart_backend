import { randomUUID } from 'crypto';
import { logger } from '../../lib/logger';
import { loadSharp, makePreviewImage, UnreadableImageError } from '../../lib/previewImage';
import { prisma } from '../../lib/prisma';
import { emitToRoom, userRoom } from '../../realtime/io';
import { keyFromUrl } from '../Moderation/moderation.service';
import { MAX_SIZE_BYTES } from '../Upload/upload.constant';
import { publicUrlFor, putStoredObject, readStoredObject, userKeyPrefix } from '../Upload/upload.service';
import type { TBookingStatus } from './booking.constant';

// Small watermarked previews of delivered photos, so the client can judge them before the full files open.
// Made after the delivery is saved, one at a time; the job picks up whatever failed or was missed.

/** Delivered, and the full files are still locked. */
const LOCKED: TBookingStatus[] = ['DELIVERED', 'CHANGES_REQUESTED', 'DISPUTED'];
const PHOTO_ENDINGS = ['.jpg', '.png', '.webp', '.heic'];
const MINUTE = 60_000;
/** Wait after each failed try. After the last one the file stays without a preview. */
const RETRY_MINUTES = [2, 10, 30, 60, 180, 360, 720, 720];
const MAX_ATTEMPTS = RETRY_MINUTES.length;
/** Storage that never answers must not block the files behind it. */
const TRY_MS = 90_000;
const MAX_PER_RUN = 200;

export type TPreviewWork = { previewKey?: unknown; previewAttempts?: unknown; previewRetryAt?: unknown };

/** A delivery row for an answer: without the columns only the preview job needs. */
export function withoutPreviewWork<T extends TPreviewWork>(row: T): Omit<T, keyof TPreviewWork> {
  const { previewKey: _key, previewAttempts: _attempts, previewRetryAt: _retryAt, ...rest } = row;
  return rest;
}

/** True while the preview of this photo is still to be made. False once it is there, or when it was given up. */
export function previewPending(d: { fileUrl: string; previewUrl: string | null } & TPreviewWork): boolean {
  if (d.previewUrl && !d.previewUrl.startsWith(d.fileUrl)) return false;
  return PHOTO_ENDINGS.some((end) => d.fileUrl.endsWith(end)) && Number(d.previewAttempts ?? 0) < MAX_ATTEMPTS;
}

const nextWithoutPreview = (now: Date) =>
  prisma.delivery.findFirst({
    where: {
      previewAttempts: { lt: MAX_ATTEMPTS },
      booking: { status: { in: LOCKED } },
      AND: [
        // Older rows may hold the full file as preview. The client never gets that one, so it needs a real preview too.
        { OR: [{ previewUrl: null }, { previewUrl: { startsWith: prisma.delivery.fields.fileUrl } }] },
        { OR: [{ previewRetryAt: null }, { previewRetryAt: { lte: now } }] },
        { OR: PHOTO_ENDINGS.map((end) => ({ fileUrl: { endsWith: end } })) },
      ],
    },
    orderBy: { createdAt: 'asc' },
  });

async function within<T>(ms: number, work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('The preview took too long')), ms);
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

async function storePreview(creatorUserId: string, fileUrl: string, previewKey: string) {
  const fileKey = keyFromUrl(fileUrl);
  if (!fileKey?.startsWith(`${userKeyPrefix(creatorUserId)}delivery/`)) throw new UnreadableImageError('Not a delivery upload of this creator');
  const file = await readStoredObject(fileKey, MAX_SIZE_BYTES.image);
  if (!file) throw new UnreadableImageError('The photo is too large');
  await putStoredObject(previewKey, await makePreviewImage(file.bytes), 'image/jpeg');
}

/** One try for one file. True when its preview was made. */
async function makeOne(d: NonNullable<Awaited<ReturnType<typeof nextWithoutPreview>>>, now: Date): Promise<boolean> {
  const booking = await prisma.booking.findUnique({ where: { id: d.bookingId } });
  const creator = booking && (await prisma.creatorProfile.findUnique({ where: { id: booking.creatorId } }));
  // Random, so it tells nothing about the full file. In the creator's folder, so it goes when the account is deleted.
  const previewKey = d.previewKey ?? `${userKeyPrefix(creator?.userId ?? '')}delivery/${randomUUID()}.jpg`;
  const attempts = d.previewAttempts + 1;
  // The claim: counted before the work, so a second server skips it and a file that kills the process is not tried for ever.
  const claim = await prisma.delivery.updateMany({
    where: { id: d.id, previewAttempts: d.previewAttempts },
    data: { previewKey, previewAttempts: attempts, previewRetryAt: new Date(now.getTime() + RETRY_MINUTES[d.previewAttempts] * MINUTE) },
  });
  if (claim.count === 0 || !booking || !creator) return false;
  try {
    await within(TRY_MS, storePreview(creator.userId, d.fileUrl, previewKey));
    await prisma.delivery.updateMany({ where: { id: d.id, previewKey }, data: { previewUrl: publicUrlFor(previewKey), previewRetryAt: null } });
  } catch (err) {
    const final = err instanceof UnreadableImageError;
    if (final) await prisma.delivery.updateMany({ where: { id: d.id, previewKey }, data: { previewAttempts: MAX_ATTEMPTS } });
    logger.warn({ deliveryId: d.id, attempts, final, reason: err instanceof Error ? err.message : 'unknown' }, 'delivery preview not made');
    return false;
  }
  // An open booking screen can load the preview now. No address in the message: the booking answer decides who sees it.
  emitToRoom(userRoom(booking.clientId), 'booking:updated', { bookingId: booking.id });
  return true;
}

let running = false;

/** Make every preview that is due. One run and one picture at a time in this process. */
export async function runDeliveryPreviews(now?: Date): Promise<number> {
  if (running || !process.env.S3_BUCKET) return 0;
  running = true;
  try {
    let made = 0;
    for (let i = 0; i < MAX_PER_RUN; i++) {
      const at = now ?? new Date();
      const next = await nextWithoutPreview(at);
      if (!next) break;
      await loadSharp(); // without the library nothing counts as a try
      if (await makeOne(next, at)) made++;
    }
    return made;
  } finally {
    running = false;
  }
}

/** Start after a delivery without waiting for it. Never throws. */
export function previewsSoon(): void {
  setImmediate(() => {
    runDeliveryPreviews().catch((err) => logger.warn({ err }, 'delivery previews stopped, the job will go on'));
  });
}
