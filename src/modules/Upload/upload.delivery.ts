import { logger } from '../../lib/logger';
import { prisma } from '../../lib/prisma';
import { signedReadUrl } from './upload.service';

// Delivered files and their previews share one folder. Previews open by their plain address like any picture.
// A full file never does: it is only handed out as a signed address, inside an answer to somebody who may have it.

const DELIVERY_KEY = /users\/([0-9a-f-]{36})\/delivery\/[0-9a-f-]{36}\.[a-z0-9]+$/;

/** Storage key of a file in a delivery folder, or null for any other address. Also reads addresses saved under an earlier base. */
const deliveryKeyOf = (url: string): string | null => DELIVERY_KEY.exec(url.split(/[?#]/)[0])?.[0] ?? null;

export const isDeliveryKey = (key: string) => deliveryKeyOf(key) === key;

/** True when the plain address of this file may open for anyone: a preview, or a picture the owner shows on the own profile. */
export async function opensByPlainAddress(key: string): Promise<boolean> {
  const ownerId = DELIVERY_KEY.exec(key)?.[1];
  if (!ownerId) return true;
  const mediaUrl = { contains: key };
  const [portfolio, avatar, inspiration] = await Promise.all([
    prisma.portfolioItem.findFirst({ where: { creator: { userId: ownerId }, mediaUrl }, select: { id: true } }),
    prisma.user.findFirst({ where: { id: ownerId, avatarUrl: mediaUrl }, select: { id: true } }),
    prisma.inspirationItem.findFirst({ where: { userId: ownerId, mediaUrl }, select: { id: true } }),
  ]);
  if (portfolio || avatar || inspiration) return true;
  const rows = await prisma.delivery.findMany({
    where: { booking: { creator: { userId: ownerId } }, OR: [{ fileUrl: mediaUrl }, { previewUrl: mediaUrl }] },
    select: { fileUrl: true },
  });
  // Older rows may name a full file as preview. Not in any row: uploaded, but not delivered yet.
  return rows.length > 0 && !rows.some((r) => r.fileUrl.includes(key));
}

/**
 * The address of a full file for one answer: signed, for one hour. Callers have checked who asks. Never save it.
 * An address that is not one of our files, or any address while storage is not set up, stays as it is.
 */
export async function fullFileUrl(url: string): Promise<string | null> {
  const key = deliveryKeyOf(url);
  if (!key || !process.env.S3_BUCKET) return url;
  try {
    return await signedReadUrl(key);
  } catch (err) {
    logger.warn({ err }, 'delivery address not made');
    return null;
  }
}
