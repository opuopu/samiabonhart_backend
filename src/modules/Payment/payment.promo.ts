import type { LedgerKind, Prisma } from '../../../generated/prisma/client';

type Db = Pick<Prisma.TransactionClient, 'ledgerEntry'>;
type TLine = { id: string; kind: LedgerKind; amountCents: number; createdAt: Date };

/** Both lines were written in one transaction, a few milliseconds apart. */
const SAME_BOOKING_MS = 2_000;

/**
 * Older bookings: a promo code was added to the wallet (`promo:<code id>:<user id>`) and spent at once, so the ledger
 * shows it as the client's credit. Gives each booking's lines with that part as PROMO_DISCOUNT; the total stays the
 * same. Matched by time, because deleting a promo code clears it from the booking. Newer bookings are returned as they are.
 */
export async function splitOldPromos<T extends TLine>(db: Db, rows: { clientId: string; promoDiscountCents?: number; ledger: T[] }[]): Promise<T[][]> {
  const spendOf = (r: (typeof rows)[number]) => (r.promoDiscountCents ? undefined : r.ledger.find((e) => e.kind === 'CREDIT_SPEND'));
  const clients = [...new Set(rows.filter(spendOf).map((r) => r.clientId))];
  if (clients.length === 0) return rows.map((r) => r.ledger);
  const promos = await db.ledgerEntry.findMany({
    where: { userId: { in: clients }, kind: 'CREDIT_ISSUE', idempotencyKey: { startsWith: 'promo:' } },
    select: { userId: true, amountCents: true, createdAt: true },
  });
  return rows.map((r) => {
    const spend = spendOf(r);
    const promo = spend && promos.find((p) => {
      const gap = spend.createdAt.getTime() - p.createdAt.getTime();
      return p.userId === r.clientId && gap >= 0 && gap <= SAME_BOOKING_MS && p.amountCents <= spend.amountCents;
    });
    if (!spend || !promo) return r.ledger;
    const own = spend.amountCents - promo.amountCents;
    return r.ledger.flatMap((e) => (e !== spend ? [e] : [
      ...(own > 0 ? [{ ...e, amountCents: own }] : []),
      { ...e, id: `${e.id}:promo`, kind: 'PROMO_DISCOUNT' as const, amountCents: promo.amountCents },
    ]));
  });
}
