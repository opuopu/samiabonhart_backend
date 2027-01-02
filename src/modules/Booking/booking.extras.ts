import { prisma } from '../../lib/prisma';
import { MIN_TIP_CENTS, tipKey } from '../Payment/payment.tips';

const PHOTO = ['jpg', 'jpeg', 'png', 'webp', 'heic', 'heif', 'gif'];
const VIDEO = ['mp4', 'mov', 'webm', 'm4v'];

/** What a delivered file is. Safe to show before the release, when its address is still locked. */
export function fileInfo(fileUrl: string) {
  const ext = /\.([a-z0-9]{2,5})$/i.exec(fileUrl.split(/[?#]/)[0])?.[1].toLowerCase() ?? null;
  const kind = ext && PHOTO.includes(ext) ? 'photo' : ext && VIDEO.includes(ext) ? 'video' : 'file';
  return { kind, fileType: ext ? ext.toUpperCase() : null } as const;
}

/** The client's own review. `tipOpen` is true while the tip on it can still be paid, `canAddTip` while it has none and one can be added. */
export async function myReviewOf(b: { id: string; clientId: string; status: string }) {
  const r = await prisma.review.findFirst({ where: { bookingId: b.id, authorId: b.clientId } });
  if (!r) return null;
  const tipCents = r.tipCents ?? 0;
  const tipPaid = tipCents > 0 && !!(await prisma.ledgerEntry.findFirst({ where: { idempotencyKey: tipKey(b.id, 'charge') } }));
  return {
    rating: r.rating, chips: r.chips ?? [], text: r.text ?? null, reply: r.reply ?? null, createdAt: r.createdAt,
    tipCents, tipPaid, tipOpen: b.status === 'RELEASED' && !tipPaid && tipCents >= MIN_TIP_CENTS,
    canAddTip: b.status === 'RELEASED' && tipCents === 0,
  };
}

/** What the creator wrote about the client of this booking. */
export async function creatorReviewOf(bookingId: string, creatorUserId: string) {
  const r = await prisma.review.findFirst({ where: { bookingId, authorId: creatorUserId } });
  return r && { rating: r.rating, chips: r.chips ?? [], text: r.text ?? null, reply: r.reply ?? null };
}

const CLOSED = ['DECLINED', 'EXPIRED', 'TAKEN', 'CANCELLED_BY_CLIENT', 'CANCELLED_BY_CREATOR', 'REFUNDED'];

/** What came back to the client when the booking closed, from the ledger. Null while it is open or was paid out. */
export async function moneyBackOf(b: { id: string; status: string }) {
  if (!CLOSED.includes(b.status)) return null;
  const rows = await prisma.ledgerEntry.findMany({ where: { bookingId: b.id, kind: { in: ['REFUND', 'CREDIT_ISSUE', 'CHARGE', 'HOLD'] } } });
  const sum = (kind: string) => rows.filter((r) => r.kind === kind).reduce((n, r) => n + r.amountCents, 0);
  // Never charged: the hold on the card was let go.
  return { toCardCents: sum('REFUND'), toCreditCents: sum('CREDIT_ISSUE'), holdReleasedCents: sum('CHARGE') > 0 ? 0 : sum('HOLD') };
}
