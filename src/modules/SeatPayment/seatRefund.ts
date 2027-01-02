import { seatRule } from './seatPayment.rules';
import { memberRefundCents } from './seatPayment.service';

const HOUR = 3_600_000;

type TSeatFacts = { amountCents: number; startsAt: Date; cancelled: boolean; /** The host changed the time or place after this seat was taken. */ fullRefund?: boolean };

/**
 * What a member gets back when they give up a paid seat, by the same rules as leavePaidSeat: now, until when all of it
 * comes back, and after that. Null when there is nothing to pay or it can no longer be given up.
 */
export async function seatRefundInfo(seat: TSeatFacts, now = new Date()) {
  const { amountCents, startsAt } = seat;
  if (amountCents <= 0 || seat.cancelled || startsAt.getTime() <= now.getTime()) return null;
  if (seat.fullRefund) return { amountCents, nowCents: amountCents, lateCents: amountCents, fullUntil: startsAt };
  const hours = await seatRule('SEAT_FULL_REFUND_HOURS');
  return {
    amountCents,
    nowCents: await memberRefundCents(amountCents, startsAt, now),
    lateCents: await memberRefundCents(amountCents, startsAt, startsAt),
    fullUntil: new Date(startsAt.getTime() - hours * HOUR),
  };
}
