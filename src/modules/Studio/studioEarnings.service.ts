import httpStatus from 'http-status';
import type { Prisma } from '../../../generated/prisma/client';
import { codedError } from '../../errors/AppError';
import { prisma } from '../../lib/prisma';
import { studioSettings } from './studio.rules';
import { studioKeyPrefix } from './studio.storage';
import { addDays, DAY_MS, dayStart, localDay } from './studio.time';
import { percentOf } from './studioInvoice.money';
import { storeAndLink } from './studioInvoice.service';
import { COUNTED } from './studioPayment.service';

// Earnings (ADR-0026). Makora: the creator's share from our ledger, after the Makora fee.
// Studio: card payments after the card fee and refunds, and payments written down by hand.

type TRange = { from: Date; to: Date };

const ofCreator = (creatorId: string) => ({ OR: [{ invoice: { creatorId } }, { request: { creatorId } }] }) satisfies Prisma.StudioPaymentWhereInput;
/** Disputed money is with the bank, so it is not counted as earned. */
const earnedWhere = (creatorId: string, r: TRange) =>
  ({ AND: [COUNTED, ofCreator(creatorId)], status: { not: 'DISPUTED' }, paidAt: { gte: r.from, lt: r.to } }) satisfies Prisma.StudioPaymentWhereInput;
const makoraWhere = (userId: string, r: TRange) => ({ userId, kind: 'TRANSFER', createdAt: { gte: r.from, lt: r.to } }) satisfies Prisma.LedgerEntryWhereInput;

const userIdOf = async (creatorId: string) => (await prisma.creatorProfile.findUniqueOrThrow({ where: { id: creatorId }, select: { userId: true } })).userId;

/** First day and the day after the last one. Weeks start on Monday, as in the app's earnings screen. */
export function periodDays(period: 'week' | 'month' | 'year', day: string): { from: string; next: string } {
  const [y, m] = day.split('-').map(Number);
  if (period === 'week') {
    const from = addDays(day, -((new Date(`${day}T00:00:00Z`).getUTCDay() + 6) % 7));
    return { from, next: addDays(from, 7) };
  }
  if (period === 'year') return { from: `${day.slice(0, 4)}-01-01`, next: `${String(y + 1).padStart(4, '0')}-01-01` };
  return { from: `${day.slice(0, 7)}-01`, next: m === 12 ? `${String(y + 1).padStart(4, '0')}-01-01` : `${day.slice(0, 5)}${String(m + 1).padStart(2, '0')}-01` };
}

export async function studioEarnings(creatorId: string, q: { period: 'week' | 'month' | 'year'; date?: string }, now = new Date()) {
  const settings = await studioSettings(creatorId);
  const { from, next } = periodDays(q.period, q.date ?? localDay(now, settings.timeZone));
  const range = { from: dayStart(from, settings.timeZone), to: dayStart(next, settings.timeZone) };
  const [makora, byMethod, waiting] = await Promise.all([
    prisma.ledgerEntry.aggregate({ where: makoraWhere(await userIdOf(creatorId), range), _sum: { amountCents: true } }),
    prisma.studioPayment.groupBy({ by: ['method'], where: earnedWhere(creatorId, range), _sum: { netCents: true, refundedCents: true } }),
    prisma.studioInvoice.aggregate({ where: { creatorId, status: { in: ['SENT', 'PARTIAL'] } }, _sum: { totalCents: true, paidCents: true }, _count: { _all: true } }),
  ]);
  const net = (method: string) => {
    const g = byMethod.find((x) => x.method === method);
    return (g?._sum.netCents ?? 0) - (g?._sum.refundedCents ?? 0);
  };
  const makoraCents = makora._sum.amountCents ?? 0;
  const studioCents = net('CARD');
  const manualCents = net('MANUAL');
  const totalCents = makoraCents + studioCents + manualCents;
  return {
    from, to: addDays(next, -1), totalCents, makoraCents, studioCents, manualCents,
    waitingCents: (waiting._sum.totalCents ?? 0) - (waiting._sum.paidCents ?? 0), waitingCount: waiting._count._all,
    setAsidePct: settings.taxSetAsidePct, setAsideCents: percentOf(Math.max(0, totalCents), settings.taxSetAsidePct),
  };
}

/** One CSV cell. Text a spreadsheet could run as a formula gets a quote mark in front. */
export function csvCell(v: string | number): string {
  if (typeof v === 'number') return String(v);
  const safe = /^[\s\uFEFF]*[=+\-@\t\r\n|%＝＋－＠]/.test(v) ? `'${v}` : v;
  return /[",\r\n;']/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}
/** Plain decimal amount, without a float: -1234 is "-12.34". */
const amount = (cents: number): string => `${cents < 0 ? '-' : ''}${Math.floor(Math.abs(cents) / 100)}.${String(Math.abs(cents) % 100).padStart(2, '0')}`;

const MAX_DAYS = 366 * 2;
const MAX_ROWS = 20_000;

export async function earningsCsv(creatorId: string, from: string, to: string): Promise<string> {
  const { timeZone } = await studioSettings(creatorId);
  const range = { from: dayStart(from, timeZone), to: dayStart(addDays(to, 1), timeZone) };
  const [transfers, payments] = await Promise.all([
    prisma.ledgerEntry.findMany({ where: makoraWhere(await userIdOf(creatorId), range), include: { booking: { select: { offerTitle: true } } }, take: MAX_ROWS + 1 }),
    prisma.studioPayment.findMany({
      where: earnedWhere(creatorId, range), take: MAX_ROWS + 1,
      include: { invoice: { select: { number: true, client: { select: { name: true } } } }, request: { select: { name: true, serviceName: true } } },
    }),
  ]);
  if (transfers.length + payments.length > MAX_ROWS) throw codedError(httpStatus.BAD_REQUEST, 'Too many rows. Choose a shorter period.', 'STUDIO_EXPORT_TOO_LONG');
  const rows = [
    ...transfers.map((t) => ({
      at: t.createdAt, source: 'Makora', ref: t.booking?.offerTitle ?? 'Session', client: '', gross: t.amountCents, fee: 0, refunded: 0, net: t.amountCents,
    })),
    ...payments.map((p) => ({
      at: p.paidAt as Date, source: p.method === 'CARD' ? 'Studio card' : 'Other payment', ref: p.invoice?.number ?? p.request?.serviceName ?? '',
      client: p.invoice?.client.name ?? p.request?.name ?? '', gross: p.amountCents, fee: p.feeCents, refunded: p.refundedCents, net: p.netCents - p.refundedCents,
    })),
  ].sort((a, b) => a.at.getTime() - b.at.getTime());
  const lines = rows.map((r) =>
    [csvCell(localDay(r.at, timeZone)), csvCell(r.source), csvCell(r.ref), csvCell(r.client), amount(r.gross), amount(r.fee), amount(r.refunded), amount(r.net)].join(','));
  // The mark at the start makes Excel read names as UTF-8.
  return `\uFEFF${['Date,Source,Invoice or service,Client,Amount USD,Card fee USD,Refunded USD,Net USD', ...lines].join('\r\n')}\r\n`;
}

export async function exportEarnings(creatorId: string, from: string, to: string) {
  if ((Date.parse(to) - Date.parse(from)) / DAY_MS > MAX_DAYS) throw codedError(httpStatus.BAD_REQUEST, 'Choose at most two years.', 'STUDIO_EXPORT_TOO_LONG');
  const csv = await earningsCsv(creatorId, from, to);
  const name = `earnings-${from}-to-${to}.csv`;
  return storeAndLink(`${studioKeyPrefix(creatorId)}exports/${name}`, Buffer.from(csv, 'utf8'), 'text/csv; charset=utf-8', name);
}
