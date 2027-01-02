import httpStatus from 'http-status';
import { codedError } from '../../errors/AppError';
import { ruleNumber } from '../../lib/ruleNumber';

// All Studio money maths (ADR-0026). Whole cents only; halves round up.

/** Largest and smallest USD amount one Stripe payment takes. */
export const MAX_CENTS = 99_999_999;
export const MIN_CARD_CENTS = 50;

export type TLineInput = { description: string; qty: number; unitPriceCents: number };
export type TDepositInput = { type: 'PERCENT' | 'AMOUNT'; value: number } | null;

const bad = (message: string) => codedError(httpStatus.BAD_REQUEST, message, 'STUDIO_INVOICE_AMOUNTS');

/** amount × parts / whole, rounded half up. Exact: with MAX_CENTS and a whole of a million every step stays an exact integer. */
export const share = (amountCents: number, parts: number, whole: number) => Math.floor((2 * amountCents * parts + whole) / (2 * whole));

/** Price × percent, for a deposit. */
export const percentOf = (amountCents: number, pct: number) => share(amountCents, pct, 100);

export function invoiceTotals(lines: TLineInput[], discountCents: number, taxBp: number) {
  const subtotalCents = lines.reduce((n, l) => n + l.qty * l.unitPriceCents, 0);
  if (subtotalCents > MAX_CENTS) throw bad('The total of this invoice is too high.');
  if (discountCents > subtotalCents) throw bad('The discount is higher than the subtotal.');
  const taxed = subtotalCents - discountCents;
  const taxCents = share(taxed, taxBp, 10_000);
  const totalCents = taxed + taxCents;
  if (totalCents > MAX_CENTS) throw bad('The total of this invoice is too high.');
  return { subtotalCents, taxCents, totalCents };
}

/** The deposit in cents. It always leaves something for the balance. */
export function depositOf(totalCents: number, deposit: TDepositInput): number {
  // A percent of a draft without lines yet is nothing so far.
  if (!deposit || (deposit.type === 'PERCENT' && totalCents === 0)) return 0;
  const cents = deposit.type === 'PERCENT' ? percentOf(totalCents, deposit.value) : deposit.value;
  if (cents <= 0 || cents >= totalCents) throw bad('The deposit must be lower than the total.');
  return cents;
}

/** Stripe takes no card payment under 50 cents, so an invoice must not leave one. */
export function assertPayable(totalCents: number, depositCents: number) {
  if (totalCents < MIN_CARD_CENTS) throw bad('The total must be at least $0.50.');
  if (depositCents > 0 && (depositCents < MIN_CARD_CENTS || totalCents - depositCents < MIN_CARD_CENTS)) {
    throw bad('The deposit and the rest must each be at least $0.50.');
  }
}

const PPM = 1_000_000;
const rate = (v: number) => Math.round(Math.min(1, Math.max(0, v)) * PPM);

/**
 * What is taken from a card payment: the card fee, which Stripe bills to Makora, plus the Makora fee.
 * Always lower than the amount (Stripe's rule).
 */
export function cardFee(amountCents: number, rules: { cardRate: number; cardFixedCents: number; makoraRate: number }) {
  const fee = share(amountCents, rate(rules.cardRate), PPM) + Math.max(0, Math.round(rules.cardFixedCents)) + share(amountCents, rate(rules.makoraRate), PPM);
  const feeCents = Math.min(fee, amountCents - 1);
  return { feeCents, netCents: amountCents - feeCents };
}

export async function cardFeeNow(amountCents: number) {
  const [cardRate, cardFixedCents, makoraRate] = await Promise.all([
    ruleNumber('STUDIO_CARD_FEE_RATE'), ruleNumber('STUDIO_CARD_FEE_FIXED_CENTS'), ruleNumber('STUDIO_INVOICE_FEE_RATE'),
  ]);
  return cardFee(amountCents, { cardRate, cardFixedCents, makoraRate });
}

/** Everything that was paid went back to the client: the invoice asks for no money any more, and it can be cancelled. */
export const allRefunded = (i: { paidCents: number; refundedCents: number }) => i.paidCents > 0 && i.refundedCents >= i.paidCents;

/** $1,234.50 */
export const usd = (cents: number) =>
  `${cents < 0 ? '-' : ''}$${(Math.abs(cents) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export type TRefundEntry = { at: string; amountCents: number };
/** The refunds of a payment after Stripe's total went from `before` to `after`. A refund that failed later is taken out again. */
export function nextRefundLog(saved: unknown, before: number, after: number, now = new Date()): TRefundEntry[] {
  const log = (Array.isArray(saved) ? saved : []) as TRefundEntry[];
  if (after > before) return [...log, { at: now.toISOString(), amountCents: after - before }];
  let back = before - after;
  const out: TRefundEntry[] = [];
  for (const e of [...log].reverse()) {
    const off = Math.min(back, e.amountCents);
    back -= off;
    if (e.amountCents > off) out.unshift({ ...e, amountCents: e.amountCents - off });
  }
  return out;
}
