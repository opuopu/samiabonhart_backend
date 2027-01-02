import type { LedgerKind, Prisma } from '../../../generated/prisma/client';
import { LEDGER_STATUS } from '../Booking/booking.constant';
import type { TSettlement } from '../Booking/booking.money';

type Tx = Prisma.TransactionClient;

export type TLedgerInput = {
  bookingId?: string | null;
  userId?: string | null;
  kind: LedgerKind;
  amountCents: number;
  currency?: string;
  providerRef?: string | null;
  idempotencyKey: string;
  scheduledFor?: Date | null;
  status?: string;
};

/** Money into a booking. A TIP is paid out as its own TRANSFER (+ PLATFORM_FEE if TIP_FEE_RATE > 0). */
export const IN_KINDS: LedgerKind[] = ['CHARGE', 'CREDIT_SPEND', 'TIP', 'REFERRAL_DISCOUNT', 'PROMO_DISCOUNT'];
/** Money out of a booking once it is settled. HOLD, RELEASE, PAYOUT are memo lines. */
export const OUT_KINDS: LedgerKind[] = ['REFUND', 'CREDIT_ISSUE', 'PLATFORM_FEE', 'TRANSFER', 'REFERRAL_RETURN', 'PROMO_RETURN'];

/** Write ledger lines. Duplicate idempotency keys are skipped, so retries are safe. */
export async function writeLedger(tx: Tx, entries: TLedgerInput[]): Promise<number> {
  const rows = entries
    .filter((e) => e.amountCents > 0)
    .map((e) => {
      if (!Number.isInteger(e.amountCents)) throw new Error(`Ledger amount must be integer cents: ${e.amountCents}`);
      return {
        bookingId: e.bookingId ?? null,
        userId: e.userId ?? null,
        kind: e.kind,
        amountCents: e.amountCents,
        currency: e.currency ?? 'usd',
        providerRef: e.providerRef ?? null,
        idempotencyKey: e.idempotencyKey,
        scheduledFor: e.scheduledFor ?? null,
        status: e.status ?? LEDGER_STATUS.done,
      };
    });
  if (!rows.length) return 0;
  const res = await tx.ledgerEntry.createMany({ data: rows, skipDuplicates: true });
  return res.count;
}

/** in - out for one booking. Zero once a booking is fully settled. */
export function bookingBalance(entries: { kind: LedgerKind; amountCents: number }[]) {
  let inCents = 0;
  let outCents = 0;
  for (const e of entries) {
    if (IN_KINDS.includes(e.kind)) inCents += e.amountCents;
    else if (OUT_KINDS.includes(e.kind)) outCents += e.amountCents;
  }
  return { inCents, outCents, balanced: inCents === outCents };
}

/** Ledger lines for a settlement. Card refund lines need the provider refund id, so the caller passes it. */
export function settlementEntries(
  b: { id: string; clientId: string; creatorUserId: string; currency: string },
  s: TSettlement,
  tag: string,
  opts: { refundRef?: string | null; payoutAt: Date },
): TLedgerInput[] {
  const key = (k: string) => `${b.id}:${tag}:${k}`;
  return [
    { bookingId: b.id, userId: b.clientId, kind: 'REFUND', amountCents: s.toCardCents, providerRef: opts.refundRef, idempotencyKey: key('refund') },
    { bookingId: b.id, userId: b.clientId, kind: 'CREDIT_ISSUE', amountCents: s.toCreditCents, idempotencyKey: key('credit') },
    { bookingId: b.id, kind: 'PLATFORM_FEE', amountCents: s.platformFeeCents, idempotencyKey: key('fee') },
    {
      bookingId: b.id,
      userId: b.creatorUserId,
      kind: 'TRANSFER',
      amountCents: s.toCreatorCents,
      idempotencyKey: key('transfer'),
      scheduledFor: opts.payoutAt,
      status: LEDGER_STATUS.scheduled,
    },
    // Back to Makora, so no user on the line.
    ...(s.referralReturnCents ? [{ bookingId: b.id, kind: 'REFERRAL_RETURN', amountCents: s.referralReturnCents, idempotencyKey: key('referral_return') }] : []),
    ...(s.promoReturnCents ? [{ bookingId: b.id, kind: 'PROMO_RETURN', amountCents: s.promoReturnCents, idempotencyKey: key('promo_return') }] : []),
  ].map((e) => ({ ...e, currency: b.currency })) as TLedgerInput[];
}
