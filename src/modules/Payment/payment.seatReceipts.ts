import httpStatus from 'http-status';
import AppError from '../../errors/AppError';
import type { Page } from '../../lib/pagination';
import { prisma } from '../../lib/prisma';
import type { TSeatKind } from '../SeatPayment/seatPayment.store';
import type { TClientTotals, TReceiptLine } from './payment.receipts';

// Receipts for paid meetup and workshop seats, only for the person who paid. One receipt per card payment: its id is
// the id of the CHARGE line. Every amount is read from the ledger, never worked out from the price or the rules.

export type TSeatReceipt = {
  id: string;
  role: 'client';
  seat: { kind: TSeatKind; eventId: string; cancelled: boolean };
  title: string | null;
  /** The host. */
  counterpart: string | null;
  sessionAt: Date;
  paidAt: Date;
  createdAt: Date;
  currency: string;
  priceCents: number;
  totals: TClientTotals;
  lines: TReceiptLine[];
};

type TLine = { id: string; kind: TReceiptLine['kind']; amountCents: number; currency: string; status: string; idempotencyKey: string | null; scheduledFor: Date | null; createdAt: Date };

/** `<kind>:<eventId>:<paymentIntentId>:charge`, as written by seatPayment.service. */
const CHARGE_KEY = /^(meetup|workshop):([^:]+):([^:]+):charge$/;
const SEAT_CHARGES = {
  kind: 'CHARGE' as const,
  OR: [{ idempotencyKey: { startsWith: 'meetup:' } }, { idempotencyKey: { startsWith: 'workshop:' } }],
};

const notFound = () => new AppError(httpStatus.NOT_FOUND, 'Receipt not found');

const EVENT = { id: true, title: true, startsAt: true, cancelledAt: true, hostId: true } as const;

async function toReceipts(userId: string, charges: TLine[]): Promise<TSeatReceipt[]> {
  const paid = charges.flatMap((line) => {
    const m = CHARGE_KEY.exec(line.idempotencyKey ?? '');
    return m ? [{ line, kind: m[1] as TSeatKind, eventId: m[2], key: `${m[1]}:${m[2]}:${m[3]}` }] : [];
  });
  if (!paid.length) return [];
  const idsOf = (kind: TSeatKind) => [...new Set(paid.filter((p) => p.kind === kind).map((p) => p.eventId))];
  const [refunds, meetups, workshops] = await Promise.all([
    prisma.ledgerEntry.findMany({
      where: { userId, kind: 'REFUND', idempotencyKey: { in: paid.flatMap((p) => [`${p.key}:refund_member`, `${p.key}:refund_cancel`]) } },
      orderBy: { createdAt: 'asc' },
    }),
    prisma.meetup.findMany({ where: { id: { in: idsOf('meetup') } }, select: EVENT }),
    prisma.workshop.findMany({ where: { id: { in: idsOf('workshop') } }, select: EVENT }),
  ]);
  const events = new Map([...meetups.map((e) => [`meetup:${e.id}`, e] as const), ...workshops.map((e) => [`workshop:${e.id}`, e] as const)]);
  const hosts = await prisma.user.findMany({
    where: { id: { in: [...new Set([...events.values()].map((e) => e.hostId))] } },
    select: { id: true, displayName: true, handle: true },
  });
  const nameOf = new Map(hosts.map((h) => [h.id, h.displayName ?? h.handle ?? null]));
  return paid.map(({ line, kind, eventId, key }) => {
    const event = events.get(`${kind}:${eventId}`);
    const back = refunds.filter((r) => r.idempotencyKey?.startsWith(`${key}:`));
    const refundedCents = back.reduce((n, r) => n + r.amountCents, 0);
    return {
      id: line.id,
      role: 'client' as const,
      seat: { kind, eventId, cancelled: event?.cancelledAt != null },
      title: event?.title ?? null,
      counterpart: event ? (nameOf.get(event.hostId) ?? null) : null,
      sessionAt: event?.startsAt ?? line.createdAt,
      paidAt: line.createdAt,
      createdAt: line.createdAt,
      currency: line.currency,
      priceCents: line.amountCents,
      totals: {
        cardCents: line.amountCents, creditCents: 0, referralDiscountCents: 0, promoDiscountCents: 0, heldCents: 0, releasedHoldCents: 0,
        tipCents: 0, refundedCents, creditBackCents: 0, totalCents: Math.max(0, line.amountCents - refundedCents),
      },
      lines: [line, ...back].map((r) => ({
        id: r.id, kind: r.kind, amountCents: r.amountCents, status: r.status, isTip: false, scheduledFor: r.scheduledFor, at: r.createdAt,
      })),
    };
  });
}

/** GET /payments/receipts/seats: newest payment first. */
export async function listSeatReceipts(userId: string, page: Page) {
  const where = { userId, ...SEAT_CHARGES };
  const [rows, total] = await Promise.all([
    prisma.ledgerEntry.findMany({ where, orderBy: { createdAt: 'desc' }, skip: page.skip, take: page.limit }),
    prisma.ledgerEntry.count({ where }),
  ]);
  return { data: await toReceipts(userId, rows), total };
}

/** GET /payments/receipts/seats/:id. Anybody but the payer gets the same 404 as for a receipt that does not exist. */
export async function getSeatReceipt(userId: string, id: string) {
  const line = await prisma.ledgerEntry.findFirst({ where: { id, userId, ...SEAT_CHARGES } });
  const [receipt] = line ? await toReceipts(userId, [line]) : [];
  if (!receipt) throw notFound();
  return receipt;
}
