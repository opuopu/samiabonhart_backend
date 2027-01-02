import httpStatus from 'http-status';
import AppError from '../../errors/AppError';
import { logger } from '../../lib/logger';
import { Page, str } from '../../lib/pagination';
import { prisma } from '../../lib/prisma';
import { withAudit } from '../Admin/admin.audit';
import { attachmentUrl, isAttachmentKey } from '../Attachment/attachment.out';
import { tellChat } from '../Attachment/attachment.scan';
import { fullFileUrl, isDeliveryKey, opensByPlainAddress } from '../Upload/upload.delivery';
import { publicUrlFor } from '../Upload/upload.service';
import { screenPhotoLater } from './moderation.ai';
import { getModerationProvider, isScannableImage } from './moderation.provider';

// SAFE-04: every confirmed upload gets a ModerationItem. With a provider (Rekognition) images are
// scanned; FLAGGED and REMOVED media are hidden from public views. Without one, items stay PENDING
// and visible until an admin looks at them. AI screening (ADR-0018) only adds a flag for review
// (source AI, aiStatus OPEN); it never changes status or hides anything.

export type MediaKind = 'avatar' | 'portfolio' | 'delivery' | 'inspiration' | 'chat';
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
    // Attachments and full delivery files do not open at their plain address.
    const readable = isAttachmentKey(storageKey) ? await attachmentUrl(storageKey) : await fullFileUrl(url);
    const labels = await provider.scanImage({ key: storageKey, url: readable ?? url });
    return await prisma.moderationItem.update({
      where: { id: item.id },
      data: { status: labels.length > 0 ? 'FLAGGED' : 'OK', labels: labels as object[] },
    });
  } catch (err) {
    logger.warn({ err, ownerId, kind }, 'moderation failed');
    return null;
  }
}

/** Queue several uploads without blocking the request. Avatars, portfolio and chat photos also get AI screening. */
export function moderateUploads(ownerId: string, urls: (string | null | undefined)[], kind: MediaKind) {
  for (const url of urls) {
    if (!url) continue;
    void moderateUpload(ownerId, url, kind);
    screenPhotoLater(ownerId, url, kind);
  }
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
  return new Set(rows.map((r) => byKey.get(r.storageKey ?? '')!).filter(Boolean));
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
const message = { select: { id: true, body: true, bookingId: true, conversationId: true, createdAt: true } };
/** Chat photos have no open address, so the admin gets a signed one. Full delivery files only go to admins who may decide disputes. */
async function urlFor(key: string, fullFiles: boolean): Promise<string | null> {
  if (isAttachmentKey(key)) return attachmentUrl(key);
  if (!isDeliveryKey(key) || (await opensByPlainAddress(key))) return publicUrlFor(key);
  return fullFiles ? fullFileUrl(publicUrlFor(key)) : null;
}
/** Approve, dismiss and remove are for admins who may decide disputes, so they get the full file. */
const withUrl = async <T extends { storageKey: string | null }>(i: T, fullFiles = true) => ({ ...i, url: i.storageKey ? await urlFor(i.storageKey, fullFiles) : null });
const SOURCES = ['UPLOAD', 'AI'];
const AI_STATUSES = ['OPEN', 'DISMISSED', 'ACTIONED'];

/** An open AI flag is closed when the admin approves (DISMISSED) or removes (ACTIONED) the item. */
const aiDone = (item: { aiStatus: string | null }, to: 'DISMISSED' | 'ACTIONED') => (item.aiStatus === 'OPEN' ? { aiStatus: to } : {});

async function load(id: string) {
  const item = await prisma.moderationItem.findUnique({ where: { id } });
  if (!item) throw new AppError(httpStatus.NOT_FOUND, 'Item not found');
  return item;
}

export const ModerationAdminService = {
  async list(p: Page, q: Record<string, unknown>, fullFiles = false) {
    const status = str(q.status);
    const source = str(q.source)?.toUpperCase();
    const aiStatus = str(q.aiStatus)?.toUpperCase();
    const where = {
      ...(status ? { status: status as never } : {}),
      ...(str(q.kind) ? { kind: str(q.kind) } : {}),
      ...(source && SOURCES.includes(source) ? { source: source as never } : {}),
      ...(aiStatus && AI_STATUSES.includes(aiStatus) ? { aiStatus: aiStatus as never } : {}),
    };
    const [rows, total] = await Promise.all([
      prisma.moderationItem.findMany({ where, skip: p.skip, take: p.limit, orderBy: { createdAt: 'asc' }, include: { owner, message } }),
      prisma.moderationItem.count({ where }),
    ]);
    return { rows: await Promise.all(rows.map((r) => withUrl(r, fullFiles))), total };
  },

  async approve(adminId: string, id: string) {
    const item = await load(id);
    const out = await withAudit(adminId, 'MODERATION_APPROVE', `moderation:${id}`, undefined, (tx) =>
      tx.moderationItem.update({ where: { id }, data: { status: 'OK', reviewedById: adminId, ...aiDone(item, 'DISMISSED') } }));
    return withUrl(out);
  },

  /** Close an AI flag without acting on the item (status and media stay as they are). */
  async dismiss(adminId: string, id: string) {
    const item = await load(id);
    if (!item.aiStatus) throw new AppError(httpStatus.BAD_REQUEST, 'This item has no AI flag');
    const out = await withAudit(adminId, 'MODERATION_AI_DISMISS', `moderation:${id}`, { aiCategory: item.aiCategory, aiSeverity: item.aiSeverity }, (tx) =>
      tx.moderationItem.update({ where: { id }, data: { aiStatus: 'DISMISSED', reviewedById: adminId } }));
    return withUrl(out);
  },

  /**
   * Hide for good: status REMOVED, and the media is taken off the profile, portfolio and board.
   * Deliveries stay for disputes. A chat photo stays in the chat as REMOVED, without an address. For a chat message item the message is hidden from the thread.
   */
  async remove(adminId: string, id: string, reason?: string) {
    const item = await load(id);
    const out = await withAudit(adminId, 'MODERATION_REMOVE', `moderation:${id}`, { reason, kind: item.kind, ownerId: item.ownerId }, async (tx) => {
      const updated = await tx.moderationItem.update({ where: { id }, data: { status: 'REMOVED', reviewedById: adminId, ...aiDone(item, 'ACTIONED') } });
      if (item.messageId) {
        await tx.message.update({ where: { id: item.messageId }, data: { blocked: true } });
      }
      if (!item.storageKey) return updated;
      if (isAttachmentKey(item.storageKey)) {
        await tx.attachment.updateMany({ where: { storageKey: item.storageKey }, data: { status: 'REMOVED' } });
        return updated;
      }
      const url = publicUrlFor(item.storageKey);
      await tx.portfolioItem.deleteMany({ where: { mediaUrl: url } });
      await tx.inspirationItem.deleteMany({ where: { mediaUrl: url } });
      await tx.user.updateMany({ where: { id: item.ownerId, avatarUrl: url }, data: { avatarUrl: null } });
      return updated;
    });
    if (item.storageKey && isAttachmentKey(item.storageKey)) {
      const file = await prisma.attachment.findUnique({ where: { storageKey: item.storageKey }, select: { messageId: true } });
      await tellChat(file?.messageId ?? null);
    }
    return withUrl(out);
  },

  flaggedCount: () => prisma.moderationItem.count({ where: { status: 'FLAGGED' } }),
  aiOpenCount: () => prisma.moderationItem.count({ where: { aiStatus: 'OPEN' } }),
};
