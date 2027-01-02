import { randomUUID } from 'crypto';
import httpStatus from 'http-status';
import type Stripe from 'stripe';
import type { Prisma, StudioPayment, StudioPaymentKind } from '../../../generated/prisma/client';
import config from '../../config';
import AppError, { codedError } from '../../errors/AppError';
import { logger } from '../../lib/logger';
import { prisma } from '../../lib/prisma';
import { tell } from '../../lib/tell';
import { ruleNumber } from '../../lib/ruleNumber';
import { getPaymentProvider, isDefiniteRejection } from '../Payment/payment.provider';
import type { StudioCheckoutState } from '../Payment/studioCheckout.provider';
import { isMakoraClient, linkState, lockCreator } from './studio.rules';
import { announceRequest, mailRequest } from './studioBooking.notice';
import { busyTimes } from './studioBooking.times';
import { allRefunded, cardFeeNow, MIN_CARD_CENTS, nextRefundLog, usd } from './studioInvoice.money';

// Card payments for Studio invoices and booking deposits (ADR-0026).
// A webhook is only a signal: every change is read from Stripe while the invoice is locked, so events that
// come twice, late or in the wrong order all end in the same state.

type Tx = Prisma.TransactionClient;
export type TTarget = { invoiceId: string } | { requestId: string };
export type TPart = 'DEPOSIT' | 'BALANCE' | 'FULL';

/** Stripe allows 30 minutes to 24 hours. */
const SESSION_MS = 60 * 60_000;
/** An open checkout is offered again only when there is time left to pay. */
const REUSE_MS = 10 * 60_000;
/** Several bounded Stripe calls may run while the row is locked. */
const LOCK_TX = { maxWait: 10_000, timeout: 90_000 } as const;

/** Kept in manualNote of a card payment that landed after the invoice was already paid. It never counts as paid. */
export const OVERPAID_NOTE = 'Paid twice, refunded automatically';
export const isOverpaid = (p: Pick<StudioPayment, 'method' | 'manualNote'>) => p.method === 'CARD' && p.manualNote === OVERPAID_NOTE;
/** The part of a deposit that can still go back. Disputed money is with the bank. */
export const refundableDeposit = (payments: StudioPayment[]): number =>
  payments.filter((p) => !isOverpaid(p) && (p.status === 'SUCCEEDED' || p.status === 'PARTIALLY_REFUNDED')).reduce((n, p) => n + p.amountCents - p.refundedCents, 0);
/** Statuses of payments that reached the creator at some point. */
export const LANDED = ['SUCCEEDED', 'PARTIALLY_REFUNDED', 'REFUNDED', 'DISPUTED'] as const;
/** Payments that count for an invoice or for earnings. */
export const COUNTED = {
  status: { in: [...LANDED] },
  OR: [{ method: 'MANUAL' }, { manualNote: null }, { manualNote: { not: OVERPAID_NOTE } }],
} satisfies Prisma.StudioPaymentWhereInput;

const conflict = (message: string, code: string) => codedError(httpStatus.CONFLICT, message, code);

function studioProvider() {
  const studio = getPaymentProvider().studio;
  if (!studio) throw new Error('The payment provider has no Studio checkout');
  return studio;
}

const targetOf = (p: Pick<StudioPayment, 'invoiceId' | 'requestId'>): TTarget =>
  p.invoiceId ? { invoiceId: p.invoiceId } : { requestId: p.requestId as string };

async function lock(tx: Tx, t: TTarget) {
  if ('invoiceId' in t) await tx.$queryRaw`SELECT 1 AS "ok" FROM "studio_invoices" WHERE "id" = ${t.invoiceId} FOR UPDATE`;
  else await tx.$queryRaw`SELECT 1 AS "ok" FROM "studio_booking_requests" WHERE "id" = ${t.requestId} FOR UPDATE`;
}

type TNews = { kind: 'PAID' | 'OVERPAID' | 'DISPUTED'; paymentId: string };

/**
 * Run `fn` with the invoice (or booking request) locked. An AppError that is returned, not thrown, keeps what
 * was already written: a payment found on the way must be saved even when the request itself is refused.
 */
export async function withTarget<T>(t: TTarget, fn: (tx: Tx, news: TNews[]) => Promise<T | AppError>): Promise<T> {
  const news: TNews[] = [];
  const out = await prisma.$transaction(async (tx) => {
    await lock(tx, t);
    return fn(tx, news);
  }, LOCK_TX);
  for (const n of news) await announce(n);
  if (out instanceof AppError) throw out;
  return out;
}

async function announce(n: TNews): Promise<void> {
  if (n.kind === 'OVERPAID') {
    // Not done now: the job tries again.
    await refundOverpaid(n.paymentId).catch((err) => logger.error({ err, paymentId: n.paymentId }, 'automatic Studio refund failed'));
  }
  try {
    const p = await prisma.studioPayment.findUnique({
      where: { id: n.paymentId },
      include: {
        invoice: { select: { id: true, number: true, client: { select: { name: true } }, creator: { select: { userId: true } } } },
        request: { select: { id: true, name: true, serviceName: true, creator: { select: { userId: true } } } },
      },
    });
    if (p?.requestId && n.kind !== 'DISPUTED') {
      // The creator first hears of a request when its deposit is paid. One that came too late goes back to the visitor.
      if (n.kind === 'PAID') await announceRequest(p.requestId, p.amountCents);
      else await mailRequest(p.requestId, 'EXPIRED', p.amountCents);
      return;
    }
    const userId = p?.invoice?.creator.userId ?? p?.request?.creator.userId;
    if (!p || !userId) return;
    const payload = p.invoice ? { invoiceId: p.invoice.id } : { requestId: p.request?.id };
    const who = p.invoice?.client.name ?? p.request?.name ?? 'Your client';
    const what = p.invoice ? `invoice ${p.invoice.number}` : `the deposit for ${p.request?.serviceName}`;
    const amount = usd(p.amountCents);
    if (n.kind === 'PAID') {
      tell(userId, 'studio.invoice_paid', payload, 'You got paid', `${who} paid ${amount} for ${what}.`);
    } else if (n.kind === 'OVERPAID') {
      tell(userId, 'studio.invoice_paid', { ...payload, refunded: true }, 'Extra payment refunded',
        `${who} paid ${amount} for ${what}, but nothing was due any more. We are sending that payment back to them.`);
    } else {
      tell(userId, 'studio.payment_disputed', payload, 'A payment is disputed',
        `${who} asked their bank to take back ${amount} for ${what}. Stripe will email you what to do next.`);
    }
  } catch (err) {
    logger.warn({ err, paymentId: n.paymentId }, 'Studio payment notice failed');
  }
}

/** Paid so far, refunds not taken off: a refund does not ask the client to pay again. */
async function paidSoFar(tx: Tx, t: TTarget): Promise<number> {
  const sum = await tx.studioPayment.aggregate({ where: { ...t, ...COUNTED }, _sum: { amountCents: true } });
  return sum._sum.amountCents ?? 0;
}

/** Write the totals and the status of an invoice from its payments. */
async function refreshInvoice(tx: Tx, invoiceId: string): Promise<void> {
  const inv = await tx.studioInvoice.findUniqueOrThrow({ where: { id: invoiceId }, select: { status: true, totalCents: true, paidAt: true } });
  const sum = await tx.studioPayment.aggregate({ where: { invoiceId, ...COUNTED }, _sum: { amountCents: true, refundedCents: true } });
  const paidCents = sum._sum.amountCents ?? 0;
  const open = inv.status !== 'VOID' && inv.status !== 'DRAFT';
  const status = !open ? inv.status : paidCents >= inv.totalCents ? 'PAID' : paidCents > 0 ? 'PARTIAL' : 'SENT';
  await tx.studioInvoice.update({
    where: { id: invoiceId },
    data: { paidCents, refundedCents: sum._sum.refundedCents ?? 0, status, paidAt: status === 'PAID' ? (inv.paidAt ?? new Date()) : null },
  });
}

/** What may still be paid. 0 when the invoice or request no longer takes money. */
async function room(tx: Tx, t: TTarget, paidAt: Date): Promise<number> {
  if ('invoiceId' in t) {
    const inv = await tx.studioInvoice.findUniqueOrThrow({ where: { id: t.invoiceId }, select: { status: true, totalCents: true, paidCents: true, refundedCents: true } });
    if ((inv.status !== 'SENT' && inv.status !== 'PARTIAL') || allRefunded(inv)) return 0;
    return Math.max(0, inv.totalCents - (await paidSoFar(tx, t)));
  }
  const req = await tx.studioBookingRequest.findUniqueOrThrow({ where: { id: t.requestId }, include: { creator: { select: { status: true, user: { select: { deletedAt: true } } } } } });
  if (req.status !== 'AWAITING_DEPOSIT' || req.expiresAt <= paidAt || req.creator.status === 'LEFT' || req.creator.user.deletedAt) return 0;
  // R1: no deposit from somebody this creator met on Makora.
  if (await isMakoraClient(req.creatorId, { source: 'OWN', email: req.email, makoraUserId: null })) return 0;
  await lockCreator(tx, req.creatorId, 'times');
  const now = new Date();
  if (req.expiresAt <= now) {
    // Paid in time, but we hear of it late: the time may be somebody else's by now.
    const endsAt = new Date(req.startsAt.getTime() + req.durationMin * 60_000);
    if (req.startsAt <= now || (await busyTimes(tx, req.creatorId, req.startsAt, endsAt, now, req.id)).length) return 0;
  }
  return Math.max(0, req.depositCents - (await paidSoFar(tx, t)));
}

/** The deposit came in: now the creator has the usual time to answer, never longer than the start. Or it came too late. */
async function settleRequest(tx: Tx, id: string, paid: boolean): Promise<void> {
  const req = await tx.studioBookingRequest.findUniqueOrThrow({ where: { id }, select: { status: true, startsAt: true } });
  if (req.status !== 'AWAITING_DEPOSIT') return;
  const now = new Date();
  const answerMs = Math.max(1, await ruleNumber('STUDIO_REQUEST_EXPIRY_HOURS')) * 3_600_000;
  await tx.studioBookingRequest.update({
    where: { id },
    data: paid ? { status: 'PENDING', expiresAt: new Date(Math.min(now.getTime() + answerMs, req.startsAt.getTime())) } : { status: 'EXPIRED', decidedAt: now },
  });
}

/** Bring one payment in line with what Stripe says. The invoice must be locked. Returns true when something changed. */
async function applyState(tx: Tx, p: StudioPayment, s: StudioCheckoutState, news: TNews[]): Promise<boolean> {
  if (!s.paid) {
    if (s.open || p.status !== 'PENDING') return false;
    await tx.studioPayment.update({ where: { id: p.id }, data: { status: 'FAILED' } });
    return true;
  }
  if (s.sessionId !== p.checkoutSessionId || s.paymentRef !== p.id || s.amountCents !== p.amountCents || s.currency !== 'usd') {
    logger.error({ paymentId: p.id, sessionId: s.sessionId, expected: p.amountCents, got: s.amountCents, currency: s.currency }, 'Studio payment does not match Stripe');
    return false;
  }
  const target = targetOf(p);
  const first = p.status === 'PENDING' || p.status === 'FAILED';
  const extra = first ? p.amountCents > (await room(tx, target, s.paidAt ?? new Date())) : isOverpaid(p);
  const refundedCents = Math.min(p.amountCents, Math.max(0, s.refundedCents));
  const status = s.dispute !== 'NONE' ? 'DISPUTED' : refundedCents >= p.amountCents ? 'REFUNDED' : refundedCents > 0 ? 'PARTIALLY_REFUNDED' : 'SUCCEEDED';
  if (!first && p.status === status && p.refundedCents === refundedCents) return false;

  await tx.studioPayment.update({
    where: { id: p.id },
    data: {
      status, refundedCents, paymentIntentId: s.paymentIntentId,
      ...(refundedCents !== p.refundedCents ? { refundLog: nextRefundLog(p.refundLog, p.refundedCents, refundedCents) } : {}),
      ...(first ? { paidAt: s.paidAt ?? new Date(), manualNote: extra ? OVERPAID_NOTE : null } : {}),
    },
  });
  if ('invoiceId' in target) await refreshInvoice(tx, target.invoiceId);
  else if (first) await settleRequest(tx, target.requestId, !extra);

  if (first) news.push({ kind: extra ? 'OVERPAID' : 'PAID', paymentId: p.id });
  if (status === 'DISPUTED' && p.status !== 'DISPUTED') news.push({ kind: 'DISPUTED', paymentId: p.id });
  return true;
}

const readAtStripe = (p: StudioPayment) =>
  studioProvider().read({ accountId: p.stripeAccountId as string, sessionId: p.checkoutSessionId as string });

/** Read one card payment at Stripe and save the result. */
export async function syncStudioPayment(paymentId: string): Promise<boolean> {
  const found = await prisma.studioPayment.findUnique({ where: { id: paymentId } });
  if (!found?.checkoutSessionId || !found.stripeAccountId) return false;
  return withTarget(targetOf(found), async (tx, news) => {
    const p = await tx.studioPayment.findUniqueOrThrow({ where: { id: paymentId } });
    return applyState(tx, p, await readAtStripe(p), news);
  });
}

type TWanted = { amountCents: number; kind: StudioPaymentKind; accountId: string };

/**
 * Close every unfinished checkout, so at most one can be paid at a time. One that asks for exactly what is
 * wanted now stays open and its link comes back. Payments found on the way are saved.
 */
export async function closeCheckouts(tx: Tx, t: TTarget, news: TNews[], keep?: (p: StudioPayment) => Promise<TWanted | null>): Promise<string | null> {
  const pending = await tx.studioPayment.findMany({ where: { ...t, method: 'CARD', status: 'PENDING' }, orderBy: { createdAt: 'desc' } });
  let link: string | null = null;
  for (const p of pending) {
    let s = await readAtStripe(p);
    if (s.open) {
      const wanted = !link && s.url && p.createdAt.getTime() + SESSION_MS - REUSE_MS > Date.now() ? await keep?.(p) : null;
      if (wanted && wanted.amountCents === p.amountCents && wanted.kind === p.kind && wanted.accountId === p.stripeAccountId) {
        link = s.url;
        continue;
      }
      try {
        await studioProvider().expire({ accountId: p.stripeAccountId as string, sessionId: p.checkoutSessionId as string });
      } catch (err) {
        logger.info({ err, paymentId: p.id }, 'Studio checkout could not be closed, reading it again');
      }
      s = await readAtStripe(p);
      // Still payable: opening another one could take the money twice.
      if (s.open) throw conflict('A payment is still in progress. Try again in a moment.', 'STUDIO_PAYMENT_IN_PROGRESS');
    }
    await applyState(tx, p, s, news);
  }
  return link;
}

const CREATOR = {
  select: { displayName: true, status: true, payoutAccountRef: true, payoutReady: true, user: { select: { deletedAt: true, suspendedAt: true } }, studio: { select: { businessName: true } } },
} as const;
type TCreatorPay = Prisma.CreatorProfileGetPayload<typeof CREATOR>;

/** The account that takes card money for this creator now, or null. */
export const cardAccount = (c: Pick<TCreatorPay, 'status' | 'payoutAccountRef' | 'payoutReady' | 'user'>): string | null =>
  c.payoutReady && linkState(c) === 'OPEN' ? c.payoutAccountRef : null;

type TDue = TWanted & { title: string };

/** What has to be paid now, from our own rows only. */
async function dueNow(tx: Tx, t: TTarget, part: TPart): Promise<TDue | AppError> {
  const noCards = () => conflict('Card payments are not available right now. Ask for another way to pay.', 'STUDIO_CARDS_OFF');
  const nameOf = (c: TCreatorPay) => c.studio?.businessName || c.displayName;
  const paid = await paidSoFar(tx, t);

  if ('requestId' in t) {
    const req = await tx.studioBookingRequest.findUniqueOrThrow({ where: { id: t.requestId }, include: { creator: CREATOR } });
    const amountCents = req.depositCents - paid;
    if (amountCents <= 0) return conflict('The deposit is already paid.', 'STUDIO_ALREADY_PAID');
    if (req.status !== 'AWAITING_DEPOSIT' || req.expiresAt <= new Date()) return conflict('This request is closed.', 'STUDIO_REQUEST_CLOSED');
    const accountId = cardAccount(req.creator);
    if (!accountId) return noCards();
    return { amountCents, kind: 'BOOKING_DEPOSIT', accountId, title: `Deposit for ${req.serviceName}, ${nameOf(req.creator)}` };
  }

  const inv = await tx.studioInvoice.findUniqueOrThrow({ where: { id: t.invoiceId }, include: { creator: CREATOR } });
  if (inv.status === 'PAID') return conflict('This invoice is already paid.', 'STUDIO_ALREADY_PAID');
  if (inv.status !== 'SENT' && inv.status !== 'PARTIAL') return conflict('This invoice was cancelled.', 'STUDIO_INVOICE_CLOSED');
  if (allRefunded(inv)) return conflict('What was paid on this invoice was refunded, so nothing is due.', 'STUDIO_INVOICE_CLOSED');
  if (part === 'DEPOSIT' && paid >= inv.depositCents) return conflict('The deposit is already paid.', 'STUDIO_DEPOSIT_PAID');
  const amountCents = (part === 'DEPOSIT' ? inv.depositCents : inv.totalCents) - paid;
  if (amountCents < MIN_CARD_CENTS) return conflict('This amount is too small for a card payment.', 'STUDIO_AMOUNT_TOO_SMALL');
  const accountId = cardAccount(inv.creator);
  if (!accountId) return noCards();
  const kind = part === 'DEPOSIT' ? 'DEPOSIT' : paid > 0 ? 'BALANCE' : 'FULL';
  return { amountCents, kind, accountId, title: `Invoice ${inv.number}, ${nameOf(inv.creator)}` };
}

/**
 * Open (or reuse) the Stripe page for an invoice or a booking deposit. The amount always comes from our rows;
 * `part` only matters for invoices. Shared by the public invoice page and the booking link.
 */
export async function startStudioCheckout(input: { target: TTarget; part?: TPart; returnPath: string }): Promise<{ checkoutUrl: string }> {
  const { target } = input;
  const part = input.part ?? 'FULL';
  return withTarget<{ checkoutUrl: string }>(target, async (tx, news) => {
    // Worked out again after each older checkout, because one of them may turn out to be paid.
    const link = await closeCheckouts(tx, target, news, async () => {
      const due = await dueNow(tx, target, part);
      return due instanceof AppError ? null : due;
    });
    const due = await dueNow(tx, target, part);
    if (due instanceof AppError) return due;
    if (link) return { checkoutUrl: link };

    const id = randomUUID();
    const fee = await cardFeeNow(due.amountCents);
    const back = `${config.site_url}${input.returnPath}?checkout=`;
    const session = await studioProvider().create({
      accountId: due.accountId,
      paymentRef: id,
      amountCents: due.amountCents,
      feeCents: fee.feeCents,
      currency: 'usd',
      title: due.title,
      successUrl: `${back}success`,
      cancelUrl: `${back}cancel`,
      expiresAt: new Date(Date.now() + SESSION_MS),
      idempotencyKey: `studio-checkout:${id}`,
    });
    // If this is not saved, the link is never given out, so nobody can pay that session.
    await tx.studioPayment.create({
      data: {
        ...target, id, kind: due.kind, method: 'CARD', amountCents: due.amountCents, ...fee,
        stripeAccountId: due.accountId, checkoutSessionId: session.sessionId,
      },
    });
    return { checkoutUrl: session.url };
  });
}

/** Cash, transfer or cheque, written down by the creator. */
export async function addManualPayment(tx: Tx, invoiceId: string, amountCents: number, note: string | null, news: TNews[]): Promise<AppError | null> {
  await closeCheckouts(tx, { invoiceId }, news);
  const inv = await tx.studioInvoice.findUniqueOrThrow({ where: { id: invoiceId } });
  if (inv.status === 'PAID') return conflict('This invoice is already paid.', 'STUDIO_ALREADY_PAID');
  if (inv.status === 'VOID') return conflict('This invoice was cancelled, so it cannot be marked as paid.', 'STUDIO_INVOICE_NOT_OPEN');
  if (inv.status !== 'SENT' && inv.status !== 'PARTIAL') return conflict('Send the invoice first.', 'STUDIO_INVOICE_NOT_OPEN');
  if (allRefunded(inv)) return conflict('What was paid on this invoice was refunded, so nothing is due. Make a copy to ask for money again.', 'STUDIO_INVOICE_NOT_OPEN');
  const left = inv.totalCents - inv.paidCents;
  if (amountCents > left) return conflict(`The balance due is ${usd(left)}. Enter that or less.`, 'STUDIO_AMOUNT_TOO_HIGH');
  const kind = inv.paidCents > 0 ? 'BALANCE' : amountCents === inv.totalCents ? 'FULL' : 'DEPOSIT';
  await tx.studioPayment.create({
    data: { invoiceId, kind, method: 'MANUAL', status: 'SUCCEEDED', amountCents, netCents: amountCents, manualNote: note, paidAt: new Date() },
  });
  await refreshInvoice(tx, invoiceId);
  return null;
}

/** Give back part or all of a card payment. The card fee is not returned, as with any Stripe refund. */
export async function refundStudioPayment(invoiceId: string, paymentId: string, amountCents: number): Promise<void> {
  await withTarget<void>({ invoiceId }, async (tx, news) => {
    const p = await tx.studioPayment.findFirst({ where: { id: paymentId, invoiceId } });
    if (!p) return codedError(httpStatus.NOT_FOUND, 'Payment not found.', 'STUDIO_NOT_FOUND');
    if (p.method !== 'CARD') return conflict('Only card payments can be refunded here.', 'STUDIO_REFUND_CARD_ONLY');
    if (isOverpaid(p)) return conflict('This payment is already being refunded.', 'STUDIO_REFUND_DONE');

    // A refund made in Stripe, or an earlier try whose answer was lost, shows up here first.
    const changed = await applyState(tx, p, await readAtStripe(p), news);
    if (changed) return conflict('This payment has just changed. Check it and try again.', 'STUDIO_PAYMENT_CHANGED');
    if (p.status === 'DISPUTED') return conflict('This payment is disputed. Answer the dispute in Stripe.', 'STUDIO_PAYMENT_DISPUTED');
    if ((p.status !== 'SUCCEEDED' && p.status !== 'PARTIALLY_REFUNDED') || !p.paymentIntentId) return conflict('This payment cannot be refunded.', 'STUDIO_REFUND_NOT_POSSIBLE');
    const left = p.amountCents - p.refundedCents;
    if (amountCents > left) return conflict(`You can refund up to ${usd(left)}.`, 'STUDIO_REFUND_TOO_HIGH');

    let failure: unknown = null;
    try {
      await studioProvider().refund({
        accountId: p.stripeAccountId as string, paymentIntentId: p.paymentIntentId, amountCents, returnFee: false,
        idempotencyKey: `studio-refund:${p.id}:${p.refundedCents}:${amountCents}`,
      });
    } catch (err) {
      failure = err;
    }
    if (failure && isDefiniteRejection(failure)) {
      logger.warn({ err: failure, paymentId }, 'Studio refund refused');
      return conflict('Stripe did not accept this refund. Check your Stripe balance and try again.', 'STUDIO_REFUND_REFUSED');
    }
    // The answer may have been lost, so Stripe's own total decides.
    const refunded = await applyState(tx, p, await readAtStripe(p), news);
    if (!refunded) {
      if (failure) throw failure;
      return conflict('The refund did not go through. Try again later.', 'STUDIO_REFUND_REFUSED');
    }
  });
}

/** Deposits of requests that ended without a booking, still to be sent back. */
export const CLOSED_DEPOSIT = {
  AND: [COUNTED, { method: 'CARD', status: { in: ['SUCCEEDED', 'PARTIALLY_REFUNDED'] }, request: { status: { in: ['DECLINED', 'EXPIRED'] } } }],
} satisfies Prisma.StudioPaymentWhereInput;

/** Send back a payment that landed when nothing was due. The fee goes back too: the creator did nothing wrong. */
export const refundOverpaid = (paymentId: string) => refundAll(paymentId, { returnFee: true, due: async (_tx, p) => isOverpaid(p) });

/** Send back the deposit of a request that was declined or ran out. The card fee stays, as with any refund. */
export const refundClosedDeposit = (paymentId: string) =>
  refundAll(paymentId, { returnFee: false, due: async (tx, p) => (await tx.studioPayment.count({ where: { AND: [CLOSED_DEPOSIT, { id: p.id }] } })) > 0 });

/** Everything that is left of a payment goes back, once: Stripe's own total is read first, while the row is locked. */
async function refundAll(paymentId: string, o: { returnFee: boolean; due: (tx: Tx, p: StudioPayment) => Promise<boolean> }): Promise<boolean> {
  const found = await prisma.studioPayment.findUnique({ where: { id: paymentId } });
  if (!found) return false;
  return withTarget(targetOf(found), async (tx, news) => {
    const p = await tx.studioPayment.findUniqueOrThrow({ where: { id: paymentId } });
    if (!p.paymentIntentId || p.status === 'REFUNDED' || !(await o.due(tx, p))) return false;
    const now = await readAtStripe(p);
    const left = p.amountCents - now.refundedCents;
    if (left > 0 && now.dispute === 'NONE') {
      await studioProvider().refund({
        accountId: p.stripeAccountId as string, paymentIntentId: p.paymentIntentId, amountCents: left,
        // With all fee rules at 0 the payment has no fee to give back.
        returnFee: o.returnFee && p.feeCents > 0,
        // Stripe repeats a refusal for the same key, so a later try gets a new one. It never returns more than was paid.
        idempotencyKey: `studio-return:${p.id}:${now.refundedCents}:${Math.floor(Date.now() / 3_600_000)}`,
      });
    }
    return applyState(tx, p, await readAtStripe(p), news);
  });
}

/** Events of a connected account that can change a Studio payment. */
export const STUDIO_EVENTS = [
  'checkout.session.completed', 'checkout.session.async_payment_succeeded', 'checkout.session.async_payment_failed', 'checkout.session.expired',
  'payment_intent.payment_failed', 'charge.refunded', 'refund.updated', 'refund.failed',
  'charge.dispute.created', 'charge.dispute.updated', 'charge.dispute.closed',
];

/** A signed event from a connected account. Unknown objects and another account's payments are left alone. */
export async function handleStudioEvent(event: Stripe.Event): Promise<boolean> {
  const account = event.account;
  if (!account || !STUDIO_EVENTS.includes(event.type)) return false;
  const obj = event.data.object as unknown as { id: string; payment_intent?: string | { id: string } | null };

  let p: StudioPayment | null = null;
  if (event.type.startsWith('checkout.session.')) {
    p = await prisma.studioPayment.findUnique({ where: { checkoutSessionId: obj.id } });
  } else {
    const ref = event.type.startsWith('payment_intent.') ? obj.id : obj.payment_intent;
    const paymentIntentId = typeof ref === 'string' ? ref : ref?.id;
    if (!paymentIntentId) return false;
    p = await prisma.studioPayment.findUnique({ where: { paymentIntentId } });
    // A refund or dispute can arrive before the checkout event that tells us the payment intent.
    if (!p && (await prisma.studioPayment.findFirst({ where: { stripeAccountId: account }, select: { id: true } }))) {
      const sessionId = await studioProvider().findSession({ accountId: account, paymentIntentId });
      if (sessionId) p = await prisma.studioPayment.findUnique({ where: { checkoutSessionId: sessionId } });
    }
  }
  if (!p) return false;
  if (p.stripeAccountId !== account) {
    logger.warn({ paymentId: p.id, eventId: event.id }, 'Studio event came from another account, ignored');
    return false;
  }
  return syncStudioPayment(p.id);
}
