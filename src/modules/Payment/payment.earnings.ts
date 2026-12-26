import httpStatus from 'http-status';
import AppError from '../../errors/AppError';
import type { Page } from '../../lib/pagination';
import { prisma } from '../../lib/prisma';
import { LEDGER_STATUS } from '../Booking/booking.constant';
import { isTipKey } from './payment.tips';

// CRTR-08: creator earnings by week and payout history. All amounts come from TRANSFER lines
// (the creator's share after the Makora fee), so they match what Stripe pays out.

const DAY = 86_400_000;
export const MAX_WEEKS = 52;

/** Monday 00:00 UTC of the week that holds `d`. */
export function weekStart(d: Date): Date {
  const day = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const shift = (day.getUTCDay() + 6) % 7; // Monday = 0
  return new Date(day.getTime() - shift * DAY);
}

type TTransfer = { bookingId: string | null; amountCents: number; status: string; idempotencyKey: string | null; createdAt: Date };
type TRating = { rating: number; createdAt: Date };

export type TWeek = {
  weekStart: string;
  sessions: number;
  earningsCents: number;
  tipsCents: number;
  totalCents: number;
  paidOutCents: number;
  pendingCents: number;
  rating: number | null;
  reviews: number;
};

const pending = (s: string) => s === LEDGER_STATUS.scheduled || s === LEDGER_STATUS.processing;
const round1 = (n: number) => Math.round(n * 10) / 10;

/** Pure: bucket transfers and ratings into `weeks` weeks ending with the week of `now` (newest first). */
export function bucketWeeks(transfers: TTransfer[], ratings: TRating[], weeks: number, now: Date): TWeek[] {
  const first = weekStart(now).getTime() - (weeks - 1) * 7 * DAY;
  const out: TWeek[] = [];
  for (let i = weeks - 1; i >= 0; i--) {
    const from = first + i * 7 * DAY;
    const to = from + 7 * DAY;
    const inWeek = <T extends { createdAt: Date }>(r: T) => r.createdAt.getTime() >= from && r.createdAt.getTime() < to;
    const t = transfers.filter(inWeek);
    const session = t.filter((r) => !isTipKey(r.idempotencyKey));
    const tips = t.filter((r) => isTipKey(r.idempotencyKey));
    const r = ratings.filter(inWeek);
    const earningsCents = session.reduce((n, x) => n + x.amountCents, 0);
    const tipsCents = tips.reduce((n, x) => n + x.amountCents, 0);
    out.push({
      weekStart: new Date(from).toISOString(),
      sessions: new Set(session.map((x) => x.bookingId)).size,
      earningsCents,
      tipsCents,
      totalCents: earningsCents + tipsCents,
      paidOutCents: t.filter((x) => x.status === LEDGER_STATUS.done).reduce((n, x) => n + x.amountCents, 0),
      pendingCents: t.filter((x) => pending(x.status)).reduce((n, x) => n + x.amountCents, 0),
      rating: r.length ? round1(r.reduce((n, x) => n + x.rating, 0) / r.length) : null,
      reviews: r.length,
    });
  }
  return out;
}

export type TNextPayout = { date: string; amountCents: number } | null;

/**
 * Pure: the next payout from pending transfers. Date = the earliest scheduled day (a transfer with no
 * date, or one already due, counts as today); amount = every pending transfer due by the end of that day (UTC).
 */
export function nextPayout(rows: { amountCents: number; scheduledFor: Date | null }[], now: Date): TNextPayout {
  if (rows.length === 0) return null;
  const due = (r: { scheduledFor: Date | null }) => Math.max(now.getTime(), r.scheduledFor?.getTime() ?? now.getTime());
  const first = Math.min(...rows.map(due));
  const d = new Date(first);
  const endOfDay = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) + DAY;
  const amountCents = rows.filter((r) => due(r) < endOfDay).reduce((n, r) => n + r.amountCents, 0);
  return amountCents > 0 ? { date: d.toISOString(), amountCents } : null;
}

async function creatorOf(userId: string) {
  const creator = await prisma.creatorProfile.findUnique({ where: { userId } });
  if (!creator) throw new AppError(httpStatus.NOT_FOUND, 'Create your creator profile first');
  return creator;
}

/** GET /payments/earnings?weeks=8 */
export async function getEarnings(userId: string, weeks: number, now = new Date()) {
  const creator = await creatorOf(userId);
  const n = Math.min(MAX_WEEKS, Math.max(1, Math.floor(weeks) || 8));
  const since = new Date(weekStart(now).getTime() - (n - 1) * 7 * DAY);
  const [transfers, ratings, byStatus, upcoming] = await Promise.all([
    prisma.ledgerEntry.findMany({
      where: { userId, kind: 'TRANSFER', createdAt: { gte: since } },
      select: { bookingId: true, amountCents: true, status: true, idempotencyKey: true, createdAt: true },
    }),
    prisma.review.findMany({
      where: { subjectId: userId, booking: { creatorId: creator.id }, createdAt: { gte: since } },
      select: { rating: true, createdAt: true },
    }),
    prisma.ledgerEntry.groupBy({ by: ['status'], where: { userId, kind: 'TRANSFER' }, _sum: { amountCents: true } }),
    prisma.ledgerEntry.findMany({
      where: { userId, kind: 'TRANSFER', status: { in: [LEDGER_STATUS.scheduled, LEDGER_STATUS.processing] } },
      select: { amountCents: true, scheduledFor: true },
    }),
  ]);
  const total = (pick: (s: string) => boolean) => byStatus.filter((g) => pick(g.status)).reduce((s, g) => s + (g._sum.amountCents ?? 0), 0);
  return {
    weeks: bucketWeeks(transfers, ratings, n, now),
    totals: {
      lifetimeCents: total(() => true),
      paidOutCents: total((s) => s === LEDGER_STATUS.done),
      pendingCents: total(pending),
      sessions: creator.completedCount,
      rating: creator.ratingCount ? round1(creator.ratingSum / creator.ratingCount) : null,
      ratingCount: creator.ratingCount,
    },
    payoutReady: creator.payoutReady,
    nextPayout: nextPayout(upcoming, now),
  };
}

/** GET /payments/payouts: creator transfers (newest first) and bank payouts from Stripe. */
export async function getPayouts(userId: string, page: Page) {
  await creatorOf(userId);
  const where = { userId, kind: 'TRANSFER' as const };
  const [rows, total, bank] = await Promise.all([
    prisma.ledgerEntry.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      skip: page.skip,
      take: page.limit,
      include: { booking: { select: { id: true, startsAt: true, offerTitle: true } } },
    }),
    prisma.ledgerEntry.count({ where }),
    prisma.ledgerEntry.findMany({ where: { userId, kind: 'PAYOUT' }, orderBy: { createdAt: 'desc' }, take: 20 }),
  ]);
  const transfers = rows.map((r) => ({
    id: r.id,
    bookingId: r.bookingId,
    title: r.booking?.offerTitle ?? null,
    sessionAt: r.booking?.startsAt ?? null,
    amountCents: r.amountCents,
    currency: r.currency,
    status: r.status,
    isTip: isTipKey(r.idempotencyKey),
    scheduledFor: r.scheduledFor,
    createdAt: r.createdAt,
  }));
  const bankPayouts = bank.map((p) => ({ id: p.id, amountCents: p.amountCents, currency: p.currency, status: p.status, createdAt: p.createdAt }));
  return { transfers, bankPayouts, total };
}
