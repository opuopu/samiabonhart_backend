import httpStatus from 'http-status';
import AppError from '../../errors/AppError';
import { logger } from '../../lib/logger';
import { Page, str } from '../../lib/pagination';
import { prisma } from '../../lib/prisma';
import { withAudit } from '../Admin/admin.audit';
import { publicUrlFor } from '../Upload/upload.service';
import { getModerationProvider, isScannableImage } from './moderation.provider';

// SAFE-04: every confirmed upload gets a ModerationItem. With a provider (Rekognition) images are
// scanned; FLAGGED and REMOVED media are hidden from public views. Without one, items stay PENDING
// and visible until an admin looks at them.

export type MediaKind = 'avatar' | 'portfolio' | 'delivery' | 'inspiration';
const HIDDEN = ['FLAGGED', 'REMOVED'] as const;

/** Storage key for one of our public media URLs, or null for anything else. */
export function keyFromUrl(url: string): string | null {
  const base = publicUrlFor('');
  if (!url.startsWith(base)) return null;
  const key = url.slice(base.length).split('?')[0];
  return key.startsWith('users/') && !key.includes('..') ? key : null;
}

/** Create (or reuse) the item for one upload and scan it if a provider is set. Never throws. */
export async function moderateUpload(ownerId: string, url: string, kind: MediaKind) {
  try {
    const storageKey = keyFromUrl(url);
    if (!storageKey) return null;
    const item = await prisma.moderationItem.upsert({
      where: { storageKey },
      create: { ownerId, storageKey, kind },
      update: {},
    });
    const provider = getModerationProvider();
    if (!provider || item.status !== 'PENDING' || !isScannableImage(storageKey)) return item;
    const labels = await provider.scanImage({ key: storageKey, url });
    return await prisma.moderationItem.update({
      where: { id: item.id },
      data: { status: labels.length > 0 ? 'FLAGGED' : 'OK', labels: labels as object[] },
    });
  } catch (err) {
    logger.warn({ err, ownerId, kind }, 'moderation failed');
    return null;
  }
}

/** Queue several uploads without blocking the request. */
export function moderateUploads(ownerId: string, urls: (string | null | undefined)[], kind: MediaKind) {
  for (const url of urls) if (url) void moderateUpload(ownerId, url, kind);
}

/** URLs from the list that must not be shown publicly (FLAGGED or REMOVED). */
export async function hiddenUrls(urls: (string | null | undefined)[]): Promise<Set<string>> {
  const byKey = new Map<string, string>();
  for (const u of urls) {
    const k = u ? keyFromUrl(u) : null;
    if (k && u) byKey.set(k, u);
  }
  if (byKey.size === 0) return new Set();
  const rows = await prisma.moderationItem.findMany({
    where: { storageKey: { in: [...byKey.keys()] }, status: { in: [...HIDDEN] } },
    select: { storageKey: true },
  });
  return new Set(rows.map((r) => byKey.get(r.storageKey)!));
}

/** Drop items whose media is hidden. */
export async function visibleOnly<T>(rows: T[], urlOf: (row: T) => string | null | undefined): Promise<T[]> {
  const hidden = await hiddenUrls(rows.map(urlOf));
  return hidden.size === 0 ? rows : rows.filter((r) => !hidden.has(urlOf(r) ?? ''));
}

/** The URL itself, or null when it is hidden (for single photos like avatars). */
export async function visibleUrl(url: string | null | undefined): Promise<string | null> {
  if (!url) return null;
  return (await hiddenUrls([url])).has(url) ? null : url;
}

const owner = { select: { id: true, displayName: true, handle: true } };
const withUrl = <T extends { storageKey: string }>(i: T) => ({ ...i, url: publicUrlFor(i.storageKey) });

async function load(id: string) {
  const item = await prisma.moderationItem.findUnique({ where: { id } });
  if (!item) throw new AppError(httpStatus.NOT_FOUND, 'Item not found');
  return item;
}

export const ModerationAdminService = {
  async list(p: Page, q: Record<string, unknown>) {
    const status = str(q.status);
    const where = {
      ...(status ? { status: status as never } : {}),
      ...(str(q.kind) ? { kind: str(q.kind) } : {}),
    };
    const [rows, total] = await Promise.all([
      prisma.moderationItem.findMany({ where, skip: p.skip, take: p.limit, orderBy: { createdAt: 'asc' }, include: { owner } }),
      prisma.moderationItem.count({ where }),
    ]);
    return { rows: rows.map(withUrl), total };
  },

  async approve(adminId: string, id: string) {
    await load(id);
    const out = await withAudit(adminId, 'MODERATION_APPROVE', `moderation:${id}`, undefined, (tx) =>
      tx.moderationItem.update({ where: { id }, data: { status: 'OK', reviewedById: adminId } }));
    return withUrl(out);
  },

  /** Hide for good: status REMOVED, and the media is taken off the profile, portfolio and board. Deliveries stay for disputes. */
  async remove(adminId: string, id: string, reason?: string) {
    const item = await load(id);
    const url = publicUrlFor(item.storageKey);
    const out = await withAudit(adminId, 'MODERATION_REMOVE', `moderation:${id}`, { reason, kind: item.kind, ownerId: item.ownerId }, async (tx) => {
      const updated = await tx.moderationItem.update({ where: { id }, data: { status: 'REMOVED', reviewedById: adminId } });
      await tx.portfolioItem.deleteMany({ where: { mediaUrl: url } });
      await tx.inspirationItem.deleteMany({ where: { mediaUrl: url } });
      await tx.user.updateMany({ where: { id: item.ownerId, avatarUrl: url }, data: { avatarUrl: null } });
      return updated;
    });
    return withUrl(out);
  },

  flaggedCount: () => prisma.moderationItem.count({ where: { status: 'FLAGGED' } }),
};
