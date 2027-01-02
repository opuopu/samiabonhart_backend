import { randomInt, randomUUID, timingSafeEqual } from 'crypto';
import httpStatus from 'http-status';
import { ZodError } from 'zod';
import type { OfferFormat, Prisma } from '../../../generated/prisma/client';
import AppError, { codedError } from '../../errors/AppError';
import config from '../../config';
import { checkContact, contactBlocked } from '../../lib/contactBlocker';
import { sendEmail } from '../../lib/email';
import { fmtTimeLeft } from '../../lib/duration';
import { logger } from '../../lib/logger';
import { notify } from '../../lib/notify';
import { tell } from '../../lib/tell';
import { isIdVerified } from '../../lib/idVerified';
import { prisma } from '../../lib/prisma';
import { countUniqueClients } from '../Trusted/trusted.service';
import { hasNowJob, isAvailableNow, lockNowJobs, PAUSED, switchOff, tellSwitchedOff } from '../CreatorProfile/availableNow';
import { CREATOR_NOT_FREE, studioBusy, studioBusyLocked } from '../Studio/studio.busy';
import { assertRemoteBookable, assertRemoteOpen, isRemote, OFFER_UNAVAILABLE } from '../Offer/offer.remote';
import { finishPaidChatOffer, tellChatOfferAccepted } from '../ChatOffer/chatOffer.accept';
import { REFERRAL_ERROR, referralTerms } from '../Referral/referral.constant';
import { referralQuote } from '../Referral/referral.discount';
import { checkPromo, claimPromo, creditBalance, freePromo, grantCredit, spendCredit, TCheckedPromo } from '../Credit/credit.service';
import { settlementEntries, TLedgerInput, writeLedger } from '../Payment/payment.ledger';
import { getOrCreateCustomer, NO_SHEET_CUSTOMER, sheetCustomer, sheetCustomerForIntent } from '../Payment/payment.customer';
import { getPaymentProvider, isDefiniteRejection, isPaymentConfigured } from '../Payment/payment.provider';
import { splitOldPromos } from '../Payment/payment.promo';
import { emailBookingReceipts } from '../Payment/payment.receipts';
import { ACCEPT_CLAIM_GIVE_UP_MS, ACCEPT_CLAIM_STALE_MS, ACTIVE_STATUSES, ARRIVAL_MINUTES, SEEN_BY_CREATOR, TBookingStatus } from './booking.constant';
import { assertClientMissedCall, callInfo } from './booking.call';
import { cancelNotice, cleanCancel, TCancelInput } from './booking.cancelReason';
import { AWAITING_DELIVERY, awaitsDelivery, deliveryDueAfter, deliveryDueFrom, deliveryInfo, isOverdue, needsDelivery } from './booking.delivery';
import { arrivalInfo, assertCheckInOpen, assertOnTheWayOpen, sameStart } from './booking.arrival';
import { partialRefundCentsOf, splitNotices } from './booking.disputeInfo';
import { creatorReviewOf, moneyBackOf, myReviewOf } from './booking.extras';
import { deliveriesOut } from './booking.files';
import { assertTransition } from './booking.machine';
import { assertNoContact, placeFor } from './booking.place';
import { previewsSoon } from './booking.preview';
import { clientCancelTier, quoteCancellation, settle, splitPrice, TCancelTier, totalPaid, TPaid, TSettlement } from './booking.money';
import { rule } from './booking.rules';
import { saveStatus } from './booking.statusEvent';
import { SYSTEM_TEXT, systemNote } from './booking.system';
import { arrivalMinutes as arrivalSchema } from './booking.validation';
import type { TChangeInput, TDeliverInput, TRequestInput } from './booking.validation';
import { deadlineFor } from './booking.window';
import { blockedAnswer } from '../Block/block.answer';
import { isBlockedEitherWay } from '../Block/block.hides';
import { recordViolation } from '../Strike/violation.service';
import { moderateUploads } from '../Moderation/moderation.service';
import { DELIVERY_MAX_FILES } from '../Upload/upload.constant';
import { isOwnMediaUrl } from '../Upload/upload.service';
import { clientAreas, NO_AREA, TClientArea } from './booking.distance';
import { assertBookable } from '../CreatorProfile/creatorLive';
import { assertAreaOpen } from '../SignupArea/signupArea.service';

type Tx = Prisma.TransactionClient;
const HOUR = 3_600_000;
const MINUTE = 60_000;
/** Longest time a booking may stay locked while its refund runs at Stripe (see REFUND_REQUEST). */
const REFUND_TX_TIMEOUT_MS = 40_000;

type TBookingRow = NonNullable<Awaited<ReturnType<typeof prisma.booking.findUnique>>>;
export type TCreatorRow = NonNullable<Awaited<ReturnType<typeof prisma.creatorProfile.findUnique>>>;
type TLoaded = { b: TBookingRow; creator: TCreatorRow };

// ---------- helpers ----------

async function load(bookingId: string): Promise<TLoaded> {
  const b = await prisma.booking.findUnique({ where: { id: bookingId } });
  if (!b) throw new AppError(httpStatus.NOT_FOUND, 'Booking not found');
  const creator = await prisma.creatorProfile.findUnique({ where: { id: b.creatorId } });
  if (!creator) throw new AppError(httpStatus.NOT_FOUND, 'Creator not found');
  return { b, creator };
}

function asClient(l: TLoaded, userId: string) {
  if (l.b.clientId !== userId) throw new AppError(httpStatus.FORBIDDEN, 'Not your booking');
}

function asCreator(l: TLoaded, userId: string) {
  if (l.creator.userId !== userId) throw new AppError(httpStatus.FORBIDDEN, 'Not your booking');
}

/** Ledger key of the HOLD line written when Stripe confirms the card authorisation. */
const cardHoldKey = (bookingId: string) => `${bookingId}:card_hold`;

type THoldRow = { id: string; status: TBookingStatus; paymentIntentId: string | null; acceptedAt: Date | null };

/** Never accepted, with a card part whose hold Stripe never confirmed. Any status: closing does not make it visible. */
async function unconfirmedHoldIds(rows: THoldRow[]): Promise<Set<string>> {
  const open = rows.filter((r) => !r.acceptedAt && r.paymentIntentId);
  if (open.length === 0) return new Set();
  const held = await prisma.ledgerEntry.findMany({
    where: { kind: 'HOLD', idempotencyKey: { in: open.map((r) => cardHoldKey(r.id)) } },
    select: { bookingId: true },
  });
  const done = new Set(held.map((h) => h.bookingId));
  return new Set(open.filter((r) => !done.has(r.id)).map((r) => r.id));
}

/** Bookings still waiting for the client's card hold. */
export const pendingHoldIds = (rows: THoldRow[]) => unconfirmedHoldIds(rows.filter((r) => r.status === 'REQUESTED'));

/**
 * The client's payment for a chat offer, not finished yet (ADR-0020). It is not a booking for anyone: it is
 * in no list, blocks nothing and closes in silence, and the chat offer stays open.
 */
const isUnpaidChatOffer = (b: { chatOfferId?: string | null; acceptedAt?: Date | null }) => !!b.chatOfferId && !b.acceptedAt;

/** The creator never sees a request whose card hold was not confirmed, not even after it closed. */
async function assertCreatorCanSee(l: TLoaded) {
  if (isUnpaidChatOffer(l.b) || (await unconfirmedHoldIds([l.b])).size > 0) throw new AppError(httpStatus.NOT_FOUND, 'Booking not found');
}

/** The message names the time left, and a Now push is loud and dropped by the push service at the deadline. */
function tellCreatorOfRequest(creatorUserId: string, b: Pick<TBookingRow, 'id' | 'kind' | 'expiresAt'>, now = new Date()) {
  const left = fmtTimeLeft(b.expiresAt.getTime() - now.getTime());
  const isNow = b.kind === 'NOW';
  void notify(creatorUserId, 'booking.requested', { bookingId: b.id, kind: b.kind, expiresAt: b.expiresAt.toISOString() }, {
    title: isNow ? 'A client wants you now' : 'New booking request',
    body: isNow ? `New request for right now. You have ${left} to answer.` : `You have a new booking request. You have ${left} to answer before it closes.`,
    urgent: isNow,
    expiresAt: b.expiresAt,
  }).catch((err) => logger.warn({ err, bookingId: b.id }, 'request notification failed'));
}

/**
 * NOTIF-01: tell the people involved after a booking status change. Never throws.
 * `seen` is false when the card hold was never confirmed, so the creator never knew about the request.
 * `cancelReason` is what the creator picked when they cancelled.
 * `back` is what the client gets back: a released card hold, credit, or nothing (all paid by a discount).
 */
function announce(l: TLoaded, to: TBookingStatus, actorId: string | null, seen = true, back: 'HOLD' | 'CREDIT' | 'NONE' = 'HOLD', cancelReason?: string | null) {
  const moneyBack = { HOLD: 'The hold was released. You were not charged.', CREDIT: 'Your credit is back.', NONE: 'You were not charged.' }[back];
  const { b, creator } = l;
  const p = { bookingId: b.id };
  const client = b.clientId;
  const maker = creator.userId;
  switch (to) {
    case 'ACCEPTED':
      return tell(client, 'booking.accepted', p, 'Booking accepted', b.kind === 'NOW' && b.arrivalMinutes
        ? `Your creator accepted and arrives in about ${b.arrivalMinutes} minutes. Your check-in code is in the booking.`
        : 'Your creator accepted. Your check-in code is in the booking.');
    case 'DECLINED':
      return tell(client, 'booking.declined', p, 'Booking declined', `The creator could not take this booking. ${moneyBack}`);
    case 'EXPIRED':
      tell(client, 'booking.expired', p, 'Request expired', `No answer in time. ${moneyBack}`);
      if (seen) tell(maker, 'booking.expired', p, 'Request expired', 'A booking request expired before you answered.');
      return;
    case 'TAKEN':
      if (seen) tell(maker, 'booking.taken', p, 'Request taken', 'Another creator accepted this request first. This does not count against you.');
      return;
    case 'ON_THE_WAY':
      return tell(client, 'booking.on_the_way', p, 'Your creator is on the way', 'Have your check-in code ready.');
    case 'STARTED':
      return tell(client, 'booking.started', p, 'Session started', 'Your session has started.');
    case 'DELIVERED':
      return tell(client, 'booking.delivered', p, 'Delivered', 'Your files are ready. Approve them, ask for a change or report a problem before payment releases.');
    case 'CANCELLED_BY_CLIENT':
      // A hold that never went through was never shown to the creator.
      if (b.status !== 'REQUESTED') tell(maker, 'booking.cancelled', p, 'Booking cancelled', 'The client cancelled this booking.');
      return;
    case 'CANCELLED_BY_CREATOR':
      return tell(client, 'booking.cancelled', p, 'Booking cancelled', `${cancelNotice(creator.displayName, cancelReason)} ${back === 'NONE' ? moneyBack : 'Your refund is on its way.'}`);
    case 'RELEASED':
      tell(client, 'payment.released', p, 'Payment released', 'Payment was released to the creator. You can leave a review.');
      return tell(maker, 'payment.released', p, 'Payment released', 'The booking is complete. Your payout is scheduled.');
    case 'REFUNDED':
      tell(client, 'payment.dispute_resolved', p, 'Report decided', back === 'NONE' ? 'This booking is closed in your favour. You were not charged.' : 'We refunded this booking.');
      return tell(maker, 'payment.dispute_resolved', p, 'Report decided', 'This booking was refunded after a report.');
    case 'DISPUTED': {
      const other = actorId === client ? maker : client;
      tell(other, 'payment.dispute_opened', p, 'Problem reported', 'A problem was reported on this booking. Payment is paused while we look into it.');
      // The reporter gets a receipt; payment stays frozen until an admin decides.
      if (actorId === client || actorId === maker) {
        tell(actorId, 'payment.dispute_received', p, 'We got it', 'We got your report and will reply within 1 business day.');
      }
      return;
    }
    default:
      return;
  }
}

/** Status change guarded by the current status (safe against races and job re-runs), plus a BookingEvent. Run it inside saveStatus, so open chats hear of it. */
async function transition(
  tx: Tx,
  b: { id: string; status: TBookingStatus },
  to: TBookingStatus,
  actorId: string | null,
  data: Prisma.BookingUncheckedUpdateManyInput = {},
  meta?: Record<string, unknown>,
  guard: Prisma.BookingWhereInput = {},
  event: { deliveryNote?: string | null; at?: Date } = {},
) {
  assertTransition(b.status, to);
  const res = await tx.booking.updateMany({ where: { ...guard, id: b.id, status: b.status }, data: { ...data, status: to } });
  if (res.count !== 1) throw new AppError(httpStatus.CONFLICT, 'Booking changed, reload and try again');
  await tx.bookingEvent.create({
    data: { bookingId: b.id, from: b.status, to, actorId, meta: (meta ?? undefined) as Prisma.InputJsonValue | undefined, ...event },
  });
}

/** What was paid: captured card + Makora credit spent + referral or promo discount (Makora's money, ADR-0021). */
async function paidOf(db: Tx, b: Pick<TBookingRow, 'id' | 'clientId' | 'promoDiscountCents'>): Promise<TPaid> {
  const ledger = await db.ledgerEntry.findMany({ where: { bookingId: b.id, kind: { in: ['CHARGE', 'CREDIT_SPEND', 'REFERRAL_DISCOUNT', 'PROMO_DISCOUNT'] } } });
  const [rows] = await splitOldPromos(db, [{ clientId: b.clientId, promoDiscountCents: b.promoDiscountCents, ledger }]);
  let cardCents = 0;
  let creditCents = 0;
  let discountCents = 0;
  let promoCents = 0;
  for (const r of rows) {
    if (r.kind === 'CHARGE') cardCents += r.amountCents;
    else if (r.kind === 'CREDIT_SPEND') creditCents += r.amountCents;
    else if (r.kind === 'PROMO_DISCOUNT') promoCents += r.amountCents;
    else discountCents += r.amountCents;
  }
  return { cardCents, creditCents, discountCents, promoCents };
}

async function feeRate() {
  return rule('PLATFORM_FEE_RATE');
}

function newSessionCode(): string {
  return String(randomInt(0, 10_000)).padStart(4, '0');
}

function sameCode(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

// ---------- card hold release ----------

/** What is left for the card after credit and discounts. */
const cardPart = (priceCents: number, paid: TPaid) => priceCents - paid.creditCents - (paid.discountCents ?? 0) - (paid.promoCents ?? 0);

/** Card part of the price: everything not covered by credit or a discount. */
export async function cardPartOf(b: TBookingRow): Promise<number> {
  return cardPart(b.priceCents, await paidOf(prisma, b));
}

/** Card part of each booking, by id. 0 when credit and discount cover it all. */
async function cardPartsOf(rows: { id: string; priceCents: number }[]): Promise<Map<string, number>> {
  const parts = new Map(rows.map((r) => [r.id, r.priceCents]));
  if (rows.length === 0) return parts;
  const spent = await prisma.ledgerEntry.findMany({
    where: { bookingId: { in: rows.map((r) => r.id) }, kind: { in: ['CREDIT_SPEND', 'REFERRAL_DISCOUNT', 'PROMO_DISCOUNT'] } },
    select: { bookingId: true, amountCents: true },
  });
  for (const e of spent) if (e.bookingId) parts.set(e.bookingId, (parts.get(e.bookingId) ?? 0) - e.amountCents);
  return parts;
}

const holdReleased = (bookingId: string) => prisma.booking.updateMany({ where: { id: bookingId, voidPending: true }, data: { voidPending: false } });

/** Last resort: the card was captured although the request closed. Gives everything back, once per booking. */
async function refundLateCapture(b: TBookingRow) {
  if (!b.paymentIntentId) return;
  const amountCents = await cardPartOf(b);
  logger.error({ bookingId: b.id, status: b.status, amountCents }, 'card was captured on a closed request, refunding');
  const key = `${b.id}:settle:refund`;
  const r = await getPaymentProvider().refund({ paymentIntentId: b.paymentIntentId, amountCents, idempotencyKey: key });
  await writeLedger(prisma, [
    { bookingId: b.id, userId: b.clientId, kind: 'CHARGE', amountCents, currency: b.currency, providerRef: b.paymentIntentId, idempotencyKey: `${b.id}:charge` },
    { bookingId: b.id, userId: b.clientId, kind: 'REFUND', amountCents, currency: b.currency, providerRef: r.id, idempotencyKey: key },
  ]);
  await holdReleased(b.id);
}

/**
 * Release the card hold of a closed request. On failure the booking keeps `voidPending`, and the
 * minute job tries again. Returns true once the hold is gone. Never throws.
 */
async function releaseHold(b: TBookingRow, idempotencyKey = `${b.id}:void`): Promise<boolean> {
  if (!b.paymentIntentId) return true;
  try {
    const provider = getPaymentProvider();
    try {
      await provider.cancel(b.paymentIntentId, idempotencyKey);
    } catch (err) {
      const { status } = await provider.getClientSecret(b.paymentIntentId);
      if (status === 'succeeded') {
        await refundLateCapture(b);
        return true;
      }
      // Already cancelled is what we want; anything else is a real failure.
      if (status !== 'canceled') throw err;
    }
    await holdReleased(b.id);
    return true;
  } catch (err) {
    logger.error({ err, bookingId: b.id }, 'card hold release failed, will retry');
    return false;
  }
}

/** Minute job: try again for one closed request. A fresh key, because Stripe replays the old failure for a used one. */
export async function retryVoid(bookingId: string, now = new Date()): Promise<boolean> {
  const b = await prisma.booking.findUnique({ where: { id: bookingId } });
  if (!b || !b.voidPending || b.status === 'REQUESTED' || b.acceptedAt) return false;
  return releaseHold(b, `${b.id}:void:${Math.floor(now.getTime() / MINUTE)}`);
}

/** The hold went through after the request closed (expired, cancelled, taken): release it. */
async function releaseLateHold(bookingId: string, now: Date) {
  await prisma.booking.updateMany({ where: { id: bookingId, acceptedAt: null }, data: { voidPending: true } });
  await retryVoid(bookingId, now);
}

/** True when the creator or Makora ended the booking and nothing of it was paid out: the promo code may be used again. */
function freesPromo(b: TBookingRow, to: TBookingStatus, actorId: string | null, s: TSettlement) {
  if (!b.promoDiscountCents || b.promoFreedAt) return false;
  if (to === 'DECLINED' || to === 'EXPIRED' || to === 'TAKEN' || to === 'CANCELLED_BY_CREATOR') return true;
  // No actor: the card payment failed and the system closed the request.
  if (to === 'CANCELLED_BY_CLIENT') return actorId === null;
  return to === 'REFUNDED' && s.toCreatorCents + s.platformFeeCents === 0;
}

/**
 * Close a booking and move the money per `s`. A request that was never accepted is closed first
 * (only while no accept is running) and its card hold is released after. For captured bookings the status
 * change comes first and locks the row, then the refund runs with one idempotency key per booking ("settle").
 * So of two exits at the same moment only the winner moves money, and a failed refund undoes the status change.
 */
async function finish(
  l: TLoaded,
  to: TBookingStatus,
  actorId: string | null,
  s: TSettlement,
  extra: {
    data?: Prisma.BookingUncheckedUpdateManyInput;
    meta?: Record<string, unknown>;
    countCancel?: boolean;
    countComplete?: boolean;
    ledger?: TLedgerInput[];
    /** Extra condition on the status change. */
    guard?: Prisma.BookingWhereInput;
    /** More writes in the same transaction. */
    inTx?: (tx: Tx) => Promise<void>;
    /** False when the creator never saw the request. */
    seen?: boolean;
    now?: Date;
    /** Replaces the usual notifications and chat row of this status. */
    tellAs?: { announce: () => void; note?: string };
    /** Both sides get a receipt, as after a release. */
    paidInFull?: boolean;
    /** Saved with a cancel by the creator. The note is never sent to anyone. */
    cancel?: { cancelReason: string | null; cancelNote: string | null };
  } = {},
) {
  const { b, creator } = l;
  assertTransition(b.status, to);
  const captured = b.status !== 'REQUESTED';
  const holdToRelease = !captured && !!b.paymentIntentId;
  if (!captured && b.acceptClaimedAt) {
    const claim = await recoverClaim(b.id, extra.now);
    if (claim !== 'FREE') {
      throw new AppError(httpStatus.CONFLICT, claim === 'BUSY' ? ACCEPT_RUNNING : 'Booking changed, reload and try again');
    }
  }

  const payoutAt = new Date(Date.now() + (await rule('PAYOUT_DELAY_HOURS')) * HOUR);
  const promoFreed = freesPromo(b, to, actorId, s);
  await saveStatus(b.id, to, async (tx) => {
    await transition(
      tx, b, to, actorId,
      { ...extra.data, ...extra.cancel, ...(holdToRelease ? { voidPending: true } : {}), ...(promoFreed ? { promoFreedAt: new Date() } : {}) },
      { ...extra.meta, settlement: s },
      captured ? (extra.guard ?? {}) : { ...extra.guard, acceptClaimedAt: null },
    );
    if (promoFreed && b.promoCodeId) await freePromo(tx, b.promoCodeId);
    let refundRef: string | null = null;
    if (s.toCardCents > 0) {
      if (!b.paymentIntentId) throw new Error(`Booking ${b.id} has card refund but no payment intent`);
      const r = await getPaymentProvider().refund({ paymentIntentId: b.paymentIntentId, amountCents: s.toCardCents, idempotencyKey: `${b.id}:settle:refund` });
      refundRef = r.id;
    }
    if (s.toCreditCents > 0) {
      await grantCredit(tx, { userId: b.clientId, amountCents: s.toCreditCents, reason: `booking:${to.toLowerCase()}`, bookingId: b.id });
    }
    await writeLedger(
      tx,
      settlementEntries({ id: b.id, clientId: b.clientId, creatorUserId: creator.userId, currency: b.currency }, s, 'settle', {
        refundRef,
        payoutAt,
      }).concat(extra.ledger ?? []),
    );
    if (extra.countCancel) await tx.creatorProfile.update({ where: { id: creator.id }, data: { cancelCount: { increment: 1 } } });
    if (extra.countComplete) {
      await tx.creatorProfile.update({ where: { id: creator.id }, data: { completedCount: { increment: 1 }, uniqueClients: await countUniqueClients(tx, creator.id) } });
    }
    await extra.inTx?.(tx);
  }, { timeout: REFUND_TX_TIMEOUT_MS });
  if (holdToRelease) await releaseHold(b);
  if (isUnpaidChatOffer(b)) return;
  if (extra.tellAs) extra.tellAs.announce();
  else announce(l, to, actorId, extra.seen, holdToRelease ? 'HOLD' : s.toCardCents + s.toCreditCents > 0 ? 'CREDIT' : 'NONE', extra.cancel?.cancelReason);
  // PAY-08: email receipts (best effort, never throws).
  void emailBookingReceipts(b.id, extra.paidInFull ? 'RELEASED' : to, s.toCardCents + s.toCreditCents, captured);
  // CHAT-03: cancellation row, then the chat locks (CHAT_OPEN_STATUSES excludes cancelled).
  if (to === 'CANCELLED_BY_CLIENT' || to === 'CANCELLED_BY_CREATOR') {
    const who = to === 'CANCELLED_BY_CLIENT' ? SYSTEM_TEXT.cancelledByClient : SYSTEM_TEXT.cancelledByCreator;
    await systemNote(b.id, extra.tellAs?.note ?? who, SYSTEM_TEXT.chatLocked);
  }
}

type TCloseExtra = Pick<NonNullable<Parameters<typeof finish>[4]>, 'countCancel' | 'guard' | 'inTx' | 'seen' | 'now' | 'cancel'>;

/** Everything goes back to the client: hold released if never accepted, full refund if already charged. */
async function fullRefund(l: TLoaded, to: TBookingStatus, tier: TCancelTier, actorId: string | null, extra: TCloseExtra = {}) {
  const paid = await paidOf(prisma, l.b);
  const rates = { feeRate: await feeRate(), lateRefundRate: 0, creditServiceRate: 0 };
  const s = quoteCancellation(tier, paid, rates);
  await finish(l, to, actorId, s, {
    // Declined, expired and taken are not cancellations; only creator cancel / no-show record a tier.
    data: to === 'CANCELLED_BY_CREATOR' ? { cancelledAt: new Date(), cancelledBy: actorId, cancelTier: tier } : {},
    meta: { tier },
    ...extra,
  });
}

/**
 * Where the delivery review stands: change rounds used and left, and when payment releases on its own.
 * `autoReleaseAt` is set only while a delivery waits for the client (the clock stops while a change is requested).
 */
export async function reviewInfo(b: Pick<TBookingRow, 'status' | 'deliveredAt' | 'changeRounds'>) {
  const max = await rule('CHANGE_ROUNDS_MAX');
  const used = b.changeRounds ?? 0;
  const waiting = b.status === 'DELIVERED' && !!b.deliveredAt;
  return {
    changeRounds: used,
    changeRoundsMax: max,
    changeRoundsLeft: Math.max(0, max - used),
    autoReleaseAt: waiting ? new Date((b.deliveredAt as Date).getTime() + (await rule('AUTO_RELEASE_HOURS')) * HOUR) : null,
  };
}

/** The client's change requests on a booking, oldest round first. */
export async function changeRequestsOf(bookingId: string) {
  const rows = await prisma.changeRequest.findMany({ where: { bookingId }, orderBy: { round: 'asc' } });
  return rows.map((c) => ({ id: c.id, round: c.round, reason: c.reason, details: c.details, createdAt: c.createdAt, answeredAt: c.answeredAt }));
}

/** One entry per delivery round, oldest first; `note` is null when the creator wrote none. */
async function deliveryNotesOf(bookingId: string) {
  const events = await prisma.bookingEvent.findMany({ where: { bookingId, to: 'DELIVERED' }, orderBy: { at: 'asc' } });
  return events.flatMap((e) => {
    // An admin decision can also set DELIVERED; only the creator's deliveries carry a round.
    const round = (e.meta as { round?: number } | null)?.round;
    return round ? [{ round, note: e.deliveryNote ?? null, createdAt: e.at }] : [];
  });
}

/** Booking as one party sees it: the creator never sees the check-in code, nor the exact place before accept. */
export async function viewFor(b: TBookingRow, viewer: 'client' | 'creator') {
  const { sessionCode, paymentIntentId, acceptClaimedAt, voidPending, groupId, chatOfferId, referralDiscountCents, promoDiscountCents, promoFreedAt, cancelReason, cancelNote, ...row } = b;
  const rest = { ...row, call: await callInfo(b), ...(await reviewInfo(b)), ...(await deliveryInfo(b)) };
  void chatOfferId; void paymentIntentId; void acceptClaimedAt; void voidPending; void promoFreedAt;
  void cancelReason; void cancelNote; // for the admins: a safety concern must not reach the client
  if (viewer === 'client') return { ...rest, groupId, sessionCode, referralDiscountCents, promoDiscountCents };
  // The creator is not told that other creators were asked too, nor about a discount Makora pays.
  const { promoCodeId: _promo, ...forCreator } = rest;
  void _promo;
  return {
    ...forCreator,
    placeText: b.acceptedAt ? b.placeText : null,
    /** False when the client gave no place: the address is then not hidden but missing. */
    placeSet: !!b.placeText || b.whereKind === 'VIDEO_CALL',
    ...(await arrivalInfo(b)),
  };
}

// ---------- client actions ----------

/**
 * R3: one active booking per client. Open Now requests of one group count as one, up to
 * REQUEST_ASK_MAX creators at once and each creator once (ADR-0019).
 */
async function assertCanAsk(db: Tx, clientId: string, creatorId: string, groupId: string | null, askMax: number) {
  const rows = await db.booking.findMany({
    where: { clientId, status: { in: ACTIVE_STATUSES } },
    select: { id: true, status: true, groupId: true, creatorId: true, chatOfferId: true, acceptedAt: true },
  });
  const active = rows.filter((b) => !isUnpaidChatOffer(b));
  const open = groupId ? active.filter((b) => b.groupId === groupId && b.status === 'REQUESTED') : [];
  const other = active.find((b) => !open.includes(b));
  if (other) throw codedError(httpStatus.CONFLICT, 'You already have an active booking', 'ACTIVE_BOOKING', { bookingId: other.id });
  if (open.some((b) => b.creatorId === creatorId)) throw new AppError(httpStatus.CONFLICT, 'You already asked this creator');
  if (open.length > 0 && open.length >= askMax) throw new AppError(httpStatus.CONFLICT, `You can ask up to ${askMax} creators at once`);
}

const CANNOT_ACCEPT = 'This request can no longer be accepted. You can decline it';
const GROUP_CLOSED = 'This request was already answered. Start a new one';

export async function requestBooking(clientId: string, input: TRequestInput) {
  const now = new Date();
  const offer = await prisma.offer.findUnique({ where: { id: input.offerId } });
  // A CHAT row is the private copy behind a chat offer; it is booked only by accepting that offer.
  if (!offer || !offer.active || offer.kind === 'CHAT') throw new AppError(httpStatus.NOT_FOUND, 'Service not found');
  const remote = isRemote(offer.format);
  const whereKind = remote ? 'VIDEO_CALL' : input.whereKind;
  if (!whereKind) throw new ZodError([{ code: 'custom', path: ['body', 'whereKind'], message: 'Required' }]);
  if (!remote && whereKind === 'VIDEO_CALL') throw new AppError(httpStatus.BAD_REQUEST, 'Choose where you will meet');
  const creator = await prisma.creatorProfile.findUnique({ where: { id: offer.creatorId } });
  if (!creator) throw new AppError(httpStatus.BAD_REQUEST, 'Creator is not taking bookings');
  if (creator.userId === clientId) throw new AppError(httpStatus.BAD_REQUEST, 'You cannot book yourself');
  if (await isBlockedEitherWay(clientId, creator.userId)) throw await blockedAnswer(clientId, creator.userId, 'Service not found');
  assertBookable(creator);
  // CRTR-09: a creator on vacation cannot receive requests.
  if (creator.vacationUntil && creator.vacationUntil.getTime() > now.getTime()) {
    throw new AppError(httpStatus.BAD_REQUEST, 'This creator is on vacation');
  }
  if (offer.hiddenAt) throw new AppError(httpStatus.CONFLICT, OFFER_UNAVAILABLE);
  if (remote) {
    if (input.kind === 'NOW') throw new AppError(httpStatus.BAD_REQUEST, 'Choose a start time for a video or phone chat');
    await assertRemoteBookable(clientId, creator.userId);
  }

  const kind = input.kind ?? 'SCHEDULED';
  const isNow = kind === 'NOW';
  const expiresAt = await deadlineFor(kind, input.startsAt ? new Date(input.startsAt) : null, now);
  // A Now request has no start until accept; the request time is kept as a stand-in.
  const startsAt = isNow || !input.startsAt ? now : new Date(input.startsAt);
  if (isNow && !isAvailableNow(creator, now)) {
    throw new AppError(httpStatus.CONFLICT, 'This creator is offline. Choose someone available now, or schedule a time');
  }
  await assertNoContact(clientId, input);
  const placeText = placeFor(whereKind, input.placeText);

  const notFree = () => new AppError(httpStatus.CONFLICT, CREATOR_NOT_FREE);
  const session = { creatorId: creator.id, startsAt, durationMin: offer.durationMin };
  // A Now request has no time yet. Checked again under a lock below.
  if (!isNow && (await studioBusy(prisma, session))) throw notFree();

  const joinGroupId = isNow ? (input.groupId ?? null) : null;
  if (joinGroupId) {
    const group = await prisma.bookingGroup.findUnique({ where: { id: joinGroupId } });
    if (!group || group.clientId !== clientId) throw new AppError(httpStatus.NOT_FOUND, 'Request not found');
    if (group.wonBookingId) throw new AppError(httpStatus.CONFLICT, GROUP_CLOSED);
  }
  const askMax = await rule('REQUEST_ASK_MAX');
  // Early answer before anything is created at Stripe; checked again under a lock below.
  await assertCanAsk(prisma, clientId, creator.id, joinGroupId, askMax);

  const { row, body } = await placeRequest(clientId, {
    creator,
    offer,
    now,
    promoCode: input.promoCode,
    useCredit: input.useCredit,
    booking: {
      kind,
      startsAt,
      expiresAt,
      whereKind,
      placeText,
      platforms: input.platforms ?? [],
      vibes: input.vibes ?? [],
      brief: input.brief ?? null,
      portfolioConsent: input.portfolioConsent ?? false,
    },
    prepare: async (tx) => {
      await assertCanAsk(tx, clientId, creator.id, joinGroupId, askMax);
      if (!isNow && (await studioBusyLocked(tx, session))) throw notFree();
      let groupId = joinGroupId;
      if (joinGroupId) {
        // Locks the group against an accept finishing right now.
        const open = await tx.bookingGroup.updateMany({ where: { id: joinGroupId, clientId, wonBookingId: null }, data: { updatedAt: new Date() } });
        if (open.count !== 1) throw new AppError(httpStatus.CONFLICT, GROUP_CLOSED);
      } else if (isNow) {
        groupId = (await tx.bookingGroup.create({ data: { clientId } })).id;
      }
      return groupId;
    },
  });
  // No card part: nothing to wait for. Otherwise the creator hears once the hold is confirmed.
  if (body.cardCents === 0) tellCreatorOfRequest(creator.userId, row);
  return body;
}

type TPlacement = {
  creator: TCreatorRow;
  offer: { id: string; title: string; durationMin: number; format: OfferFormat; priceCents: number; currency: string };
  booking: Pick<
    Prisma.BookingUncheckedCreateInput,
    'kind' | 'startsAt' | 'expiresAt' | 'whereKind' | 'placeText' | 'platforms' | 'vibes' | 'brief' | 'portfolioConsent' | 'chatOfferId'
  >;
  promoCode?: string;
  useCredit?: boolean;
  now: Date;
  /** Checks under a lock on the client's row, in the insert transaction. Returns the request group. */
  prepare: (tx: Tx) => Promise<string | null>;
};

/** Saves a request with its card hold still to be confirmed. `body` is what the payment screen needs. */
export async function placeRequest(clientId: string, p: TPlacement) {
  // Every request comes through here, accepted chat offers too (ADR-0024).
  await assertAreaOpen(clientId);
  const { creator, offer, now } = p;
  const priceCents = offer.priceCents;
  const { platformFeeCents, creatorCents } = splitPrice(priceCents, await feeRate());

  // Work out credit before charging, so the payment intent has the right amount.
  let promo: TCheckedPromo | null = null;
  if (p.promoCode) promo = await checkPromo(prisma, clientId, p.promoCode, priceCents, now);
  // Not combined with a promo code: then the referral stays unused (ADR-0021).
  const terms = p.promoCode ? null : await referralTerms();
  const discountFor = async (db: Tx) => (terms ? (await referralQuote(db, { clientId, creatorId: creator.id, priceCents }, terms)).discountCents : 0);
  const referralDiscountCents = await discountFor(prisma);
  // Makora pays the promo discount. It never becomes the client's credit, so it cannot come back as money.
  const promoDiscountCents = promo?.discountCents ?? 0;
  const toPayCents = priceCents - referralDiscountCents - promoDiscountCents;
  const creditCents = p.useCredit ? Math.min(await creditBalance(prisma, clientId), toPayCents) : 0;
  const cardCents = toPayCents - creditCents;
  // No card payments available: stop before anything is written (no booking, no credit spent).
  if (cardCents > 0 && !isPaymentConfigured()) {
    throw new AppError(httpStatus.SERVICE_UNAVAILABLE, 'Card payments are not available right now. Please try again later.');
  }

  const id = randomUUID();
  const provider = cardCents > 0 ? getPaymentProvider() : null;
  // Customer and sheet key come first, so a failure here leaves no intent behind (T-060).
  const sheet = provider ? await sheetCustomer(provider, await getOrCreateCustomer(provider, clientId)) : NO_SHEET_CUSTOMER;
  const pi = provider
    ? await provider.createPaymentIntent({
        bookingId: id,
        customerId: sheet.customerId ?? undefined,
        amountCents: cardCents,
        currency: offer.currency,
        idempotencyKey: `${id}:pi`,
      })
    : null;
  // No booking row exists yet and the client never got the secret, so there is no money on this intent.
  const dropIntent = async () => {
    if (provider && pi) await provider.cancel(pi.id, `${id}:void`).catch((err) => logger.error({ err, paymentIntentId: pi.id }, 'unused payment intent cancel failed'));
  };
  if (pi && !pi.clientSecret) {
    await dropIntent();
    throw new AppError(httpStatus.SERVICE_UNAVAILABLE, 'Card payments are not available right now. Please try again later.');
  }

  try {
    const booking = await prisma.$transaction(async (tx) => {
      // Locks the client's row: two requests at the same moment queue here, so the checks below hold.
      await tx.user.updateMany({ where: { id: clientId }, data: { updatedAt: new Date() } });
      const groupId = await p.prepare(tx);
      // The card amount was fixed before the lock. Another booking may have used the discount, or freed it, since then.
      if ((await discountFor(tx)) !== referralDiscountCents) {
        throw codedError(httpStatus.CONFLICT, 'The price changed. Please check it and try again', REFERRAL_ERROR.amountChanged);
      }
      if (promo) await claimPromo(tx, clientId, promo);
      const created = await tx.booking.create({
        data: {
          id,
          clientId,
          creatorId: creator.id,
          offerId: offer.id,
          offerTitle: offer.title,
          durationMin: offer.durationMin,
          format: offer.format,
          groupId,
          requestedAt: now,
          ...p.booking,
          priceCents,
          platformFeeCents,
          creatorCents,
          referralDiscountCents,
          promoDiscountCents,
          currency: offer.currency,
          sessionCode: newSessionCode(),
          paymentIntentId: pi?.id ?? null,
          promoCodeId: promo?.id ?? null,
        },
      });
      await writeLedger(tx, [
        { bookingId: id, kind: 'REFERRAL_DISCOUNT', amountCents: referralDiscountCents, currency: offer.currency, idempotencyKey: `${id}:referral_discount` },
        { bookingId: id, kind: 'PROMO_DISCOUNT', amountCents: promoDiscountCents, currency: offer.currency, idempotencyKey: `${id}:promo_discount` },
      ]);
      if (creditCents > 0) {
        // Soonest-expiring credit first; fails with 409 if the wallet changed since the quote.
        await spendCredit(tx, clientId, creditCents, { reason: 'booking:spend', bookingId: id });
        await writeLedger(tx, [
          { bookingId: id, userId: clientId, kind: 'CREDIT_SPEND', amountCents: creditCents, currency: offer.currency, idempotencyKey: `${id}:credit_spend` },
        ]);
      }
      await tx.bookingEvent.create({ data: { bookingId: id, from: null, to: 'REQUESTED', actorId: clientId } });
      return created;
    });
    return {
      row: booking,
      body: {
        booking: { ...(await viewFor(booking, 'client')), paymentPending: cardCents > 0, cardCents },
        clientSecret: pi?.clientSecret ?? null,
        ...(pi ? sheet : NO_SHEET_CUSTOMER),
        cardCents,
        creditCents,
        referralDiscountCents,
        promoDiscountCents,
      },
    };
  } catch (err) {
    await dropIntent();
    throw err;
  }
}

/** Client fetches the card hold secret again (payment sheet was closed). Only while the hold is pending. */
export async function getPaymentSecret(clientId: string, bookingId: string) {
  const l = await load(bookingId);
  asClient(l, clientId);
  const noHold = () => new AppError(httpStatus.CONFLICT, 'No card payment is waiting for this booking');
  if (!l.b.paymentIntentId || (await pendingHoldIds([l.b])).size === 0) throw noHold();
  if (await isBlockedEitherWay(clientId, l.creator.userId)) throw noHold();
  if (!isPaymentConfigured()) throw new AppError(httpStatus.SERVICE_UNAVAILABLE, 'Card payments are not available right now');
  const provider = getPaymentProvider();
  const pi = await provider.getClientSecret(l.b.paymentIntentId);
  // requires_capture: card already held, the webhook is on its way. canceled: nothing to pay into.
  if (pi.status === 'requires_capture' || pi.status === 'canceled' || pi.status === 'succeeded') throw noHold();
  if (!pi.clientSecret) throw new AppError(httpStatus.SERVICE_UNAVAILABLE, 'Card payments are not available right now');
  const paid = await paidOf(prisma, l.b);
  const sheet = await sheetCustomerForIntent(provider, clientId, pi.customerId);
  return { clientSecret: pi.clientSecret, ...sheet, cardCents: cardPart(l.b.priceCents, paid) };
}

export async function quoteClientCancel(clientId: string, bookingId: string, now = new Date()) {
  const l = await load(bookingId);
  asClient(l, clientId);
  assertTransition(l.b.status, 'CANCELLED_BY_CLIENT');
  const tier = clientCancelTier(l.b.status, l.b.startsAt, now, await rule('CANCEL_FREE_WINDOW_HOURS'));
  const paid = await paidOf(prisma, l.b);
  // Before accept the card is only authorised, so "paid" there has no card part; show the card as coming back too.
  const shown = tier === 'BEFORE_ACCEPT' ? { ...paid, cardCents: cardPart(l.b.priceCents, paid) } : paid;
  const s = quoteCancellation(tier, shown, {
    feeRate: await feeRate(),
    lateRefundRate: await rule('CANCEL_LATE_REFUND_RATE'),
    creditServiceRate: await rule('CANCEL_CREDIT_SERVICE_RATE'),
  });
  return { tier, ...s };
}

export async function cancelByClient(clientId: string, bookingId: string, now = new Date()) {
  const l = await load(bookingId);
  asClient(l, clientId);
  assertTransition(l.b.status, 'CANCELLED_BY_CLIENT');
  const tier = clientCancelTier(l.b.status, l.b.startsAt, now, await rule('CANCEL_FREE_WINDOW_HOURS'));
  const paid = await paidOf(prisma, l.b);
  const s = quoteCancellation(tier, paid, {
    feeRate: await feeRate(),
    lateRefundRate: await rule('CANCEL_LATE_REFUND_RATE'),
    creditServiceRate: await rule('CANCEL_CREDIT_SERVICE_RATE'),
  });
  await finish(l, 'CANCELLED_BY_CLIENT', clientId, s, {
    data: { cancelledAt: now, cancelledBy: clientId, cancelTier: tier },
    meta: { tier },
    now,
  });
  return { tier, ...s };
}

/** Client reports that the creator did not show up: full refund, counts against the creator. */
export async function reportNoShow(clientId: string, bookingId: string, now = new Date()) {
  const l = await load(bookingId);
  asClient(l, clientId);
  assertTransition(l.b.status, 'CANCELLED_BY_CREATOR');
  const grace = await rule('NO_SHOW_GRACE_MINUTES');
  if (now.getTime() < l.b.startsAt.getTime() + grace * 60_000) {
    throw new AppError(httpStatus.BAD_REQUEST, 'Too early to report a no-show');
  }
  await fullRefund(l, 'CANCELLED_BY_CREATOR', 'NO_SHOW', clientId, { countCancel: true });
}

export async function approve(clientId: string, bookingId: string) {
  const l = await load(bookingId);
  asClient(l, clientId);
  await releaseBooking(bookingId, clientId);
}

/**
 * Ask for a change: only the client, only on a delivery that waits for review, CHANGE_ROUNDS_MAX times per booking.
 * The money stays held and nothing releases on its own until the creator delivers again.
 */
export async function requestChange(clientId: string, bookingId: string, input: TChangeInput, now = new Date()) {
  if (checkContact(input.details).blocked) throw new AppError(httpStatus.BAD_REQUEST, contactBlocked('in a change request'));
  const l = await load(bookingId);
  asClient(l, clientId);
  if (l.b.status !== 'DELIVERED') throw new AppError(httpStatus.CONFLICT, 'You can ask for a change only while a delivery waits for your review');
  const [max, hours] = await Promise.all([rule('CHANGE_ROUNDS_MAX'), rule('AUTO_RELEASE_HOURS')]);
  const used = l.b.changeRounds ?? 0;
  if (used >= max) {
    throw codedError(httpStatus.CONFLICT, `You have used all ${max} change requests. Approve the work or report a problem.`, 'CHANGE_ROUNDS_USED');
  }
  // Past the review window the payment is due for release, even if the job has not run yet.
  if (l.b.deliveredAt && now.getTime() > l.b.deliveredAt.getTime() + hours * HOUR) {
    throw new AppError(httpStatus.BAD_REQUEST, 'The review window has closed');
  }
  const round = used + 1;
  // The new version has its own due date, with the same more-time and refund rules as the first delivery.
  const newVersionDueAt = await deliveryDueAfter(now);
  await saveStatus(bookingId, 'CHANGES_REQUESTED', async (tx) => {
    // Guarded by the status and the round count, so two requests at once use one round.
    await transition(tx, l.b, 'CHANGES_REQUESTED', clientId, { changeRounds: round, deliveryDueAt: newVersionDueAt, pendingExtensionId: null }, { round, reason: input.reason }, { changeRounds: used });
    await tx.changeRequest.create({ data: { bookingId, round, reason: input.reason, details: input.details, requestedById: clientId, createdAt: now } });
  });
  tell(l.creator.userId, 'booking.change_requested', { bookingId, round, reason: input.reason }, 'Change requested',
    'Upload a new version. Payment stays on hold until then.');
  await systemNote(bookingId, SYSTEM_TEXT.changeRequested);
  return { status: 'CHANGES_REQUESTED' as const, changeRounds: round, changeRoundsMax: max, changeRoundsLeft: Math.max(0, max - round) };
}

/** Copy of a problem report for the support inbox (address from config). Best effort: never fails the report. */
function emailSupportOfReport(l: TLoaded, actorId: string | null, reason: string) {
  const to = config.support_email;
  if (!to) return;
  const by = actorId === l.b.clientId ? 'client' : actorId === l.creator.userId ? 'creator' : actorId ? 'admin' : 'system';
  const text = [
    `A problem was reported on booking ${l.b.id}. Payment is on hold until Makora decides.`,
    `Reported by: ${by}${actorId ? ` (user ${actorId})` : ''}`,
    `Status before the report: ${l.b.status}`,
    `Service: ${l.b.offerTitle}`,
    `Price: ${(l.b.priceCents / 100).toFixed(2)} ${l.b.currency.toUpperCase()}`,
    `Change rounds used: ${l.b.changeRounds ?? 0}`,
    '',
    'What they wrote:',
    reason,
    '',
    'Open the booking in the admin panel (Disputes) to decide.',
  ].join('\n');
  void sendEmail({ to, subject: `Problem reported on booking ${l.b.id}`, text }).catch((err) => logger.warn({ err, bookingId: l.b.id }, 'support email for a report failed'));
}

/** BOOK-11: report a problem. Pauses payment until an admin decides. */
export async function openDispute(actorId: string | null, bookingId: string, reason: string, opts: { asClientId?: string; now?: Date } = {}) {
  const l = await load(bookingId);
  if (opts.asClientId) asClient(l, opts.asClientId);
  assertTransition(l.b.status, 'DISPUTED');
  if (opts.asClientId && l.b.status === 'DELIVERED' && l.b.deliveredAt) {
    const windowEnd = l.b.deliveredAt.getTime() + (await rule('AUTO_RELEASE_HOURS')) * HOUR;
    if ((opts.now ?? new Date()).getTime() > windowEnd) throw new AppError(httpStatus.BAD_REQUEST, 'The report window has closed');
  }
  const at = opts.now ?? new Date();
  await saveStatus(bookingId, 'DISPUTED', async (tx) => {
    // Makora decides from here: a request for more time that was not answered is closed.
    await transition(tx, l.b, 'DISPUTED', actorId, { pendingExtensionId: null }, { reason });
    if (l.b.pendingExtensionId) await tx.deliveryExtension.updateMany({ where: { bookingId, status: 'PENDING' }, data: { status: 'CLOSED', answeredAt: at } });
  });
  announce(l, 'DISPUTED', opts.asClientId ?? actorId);
  emailSupportOfReport(l, opts.asClientId ?? actorId, reason);
}

// ---------- creator actions ----------

export async function assertCreatorCanWork(userId: string, creator: TCreatorRow) {
  const user = await prisma.user.findUnique({ where: { id: userId } });
  if (!isIdVerified(user)) throw new AppError(httpStatus.FORBIDDEN, 'Verify your ID before accepting bookings');
  if (!creator.payoutReady || !creator.payoutAccountRef) {
    throw new AppError(httpStatus.FORBIDDEN, 'Add payout details before accepting bookings');
  }
}

const ACCEPT_RUNNING = 'This request is being accepted right now. Please try again in a moment';
const TAKEN_MESSAGE = 'Another creator accepted this request first';

/** Undo a claim so the request (and its group) can be accepted, declined or expire again. */
async function releaseClaim(b: TBookingRow, claimedAt: Date) {
  await prisma.$transaction(async (tx) => {
    const mine = await tx.booking.updateMany({
      where: { id: b.id, status: 'REQUESTED', acceptClaimedAt: claimedAt },
      data: { acceptClaimedAt: null, arrivalMinutes: null },
    });
    if (mine.count === 1 && b.groupId) {
      await tx.bookingGroup.updateMany({
        where: { id: b.groupId, claimedBookingId: b.id, wonBookingId: null },
        data: { claimedBookingId: null, claimedAt: null },
      });
    }
  });
}

/**
 * Capture the hold of a claimed request. The key belongs to the claim, so trying again is safe: Stripe
 * answers with the first result, or with a conflict while the first call is still running.
 * REJECTED means it is certain that this capture can never land. UNKNOWN means it still might.
 */
async function tryCapture(b: TBookingRow, paymentIntentId: string, claimedAt: Date): Promise<'CAPTURED' | 'REJECTED' | 'UNKNOWN'> {
  const provider = getPaymentProvider();
  try {
    await provider.capture(paymentIntentId, `${b.id}:capture:${claimedAt.getTime()}`);
    return 'CAPTURED';
  } catch (err) {
    logger.warn({ err, bookingId: b.id }, 'capture failed');
    try {
      const { status } = await provider.getClientSecret(paymentIntentId);
      if (status === 'succeeded') return 'CAPTURED'; // only the answer was lost
      if (status === 'canceled') return 'REJECTED';
      // A hold that still looks open after a timeout proves nothing: the first call may be on its way.
      return isDefiniteRejection(err) && status !== 'processing' ? 'REJECTED' : 'UNKNOWN';
    } catch (readErr) {
      logger.error({ err: readErr, bookingId: b.id }, 'capture result unknown, left for recovery');
      return 'UNKNOWN';
    }
  }
}

/** Cancel the intent of an accept nobody finished. Once cancelled, no late capture can land. */
async function cancelAbandoned(b: TBookingRow, paymentIntentId: string, now: Date): Promise<'CAPTURED' | 'CANCELED' | 'UNKNOWN'> {
  const provider = getPaymentProvider();
  try {
    await provider.cancel(paymentIntentId, `${b.id}:abandon:${Math.floor(now.getTime() / MINUTE)}`);
    return 'CANCELED';
  } catch (err) {
    const { status } = await provider.getClientSecret(paymentIntentId);
    if (status === 'succeeded') return 'CAPTURED';
    if (status === 'canceled') return 'CANCELED';
    logger.error({ err, bookingId: b.id }, 'abandoned accept not cancelled, will retry');
    return 'UNKNOWN';
  }
}

/**
 * Deal with a claim left on a request. BUSY: an accept is running, or Stripe cannot tell yet (the minute
 * job asks again). ACCEPTED: an interrupted accept was finished here. FREE: the claim is gone and its
 * capture can never land. A very old claim is not charged any more: its intent is cancelled and the request closed.
 */
export async function recoverClaim(bookingId: string, now = new Date()): Promise<'FREE' | 'BUSY' | 'ACCEPTED'> {
  const l = await load(bookingId);
  const claimedAt = l.b.acceptClaimedAt;
  if (l.b.status !== 'REQUESTED' || !claimedAt) return l.b.acceptedAt ? 'ACCEPTED' : 'FREE';
  if (now.getTime() - claimedAt.getTime() < ACCEPT_CLAIM_STALE_MS) return 'BUSY';
  const cardCents = await cardPartOf(l.b);
  if (cardCents > 0 && l.b.paymentIntentId) {
    const giveUp = now.getTime() - claimedAt.getTime() >= ACCEPT_CLAIM_GIVE_UP_MS;
    let result: 'CAPTURED' | 'REJECTED' | 'CANCELED' | 'UNKNOWN';
    try {
      result = giveUp ? await cancelAbandoned(l.b, l.b.paymentIntentId, now) : await tryCapture(l.b, l.b.paymentIntentId, claimedAt);
    } catch (err) {
      logger.error({ err, bookingId }, 'stale accept not settled, will retry');
      result = 'UNKNOWN';
    }
    if (result === 'UNKNOWN') return 'BUSY';
    if (result === 'CAPTURED') {
      await finalizeAccept(l, claimedAt, cardCents);
      return 'ACCEPTED';
    }
    if (result === 'CANCELED') {
      await releaseClaim(l.b, claimedAt);
      // The hold is gone, so this request cannot be accepted any more. The creator did answer: not counted as ignored.
      const closed = await load(bookingId);
      if (closed.b.status === 'REQUESTED' && !closed.b.acceptClaimedAt) await fullRefund(closed, 'EXPIRED', 'BEFORE_ACCEPT', null, { seen: false, now });
      return 'FREE';
    }
  }
  await releaseClaim(l.b, claimedAt);
  return 'FREE';
}

/**
 * Take the request, and its group, before any card is touched. Only one accept can hold a group, so a
 * creator who loses is stopped here and that hold is never captured.
 * Returns the claim time, or null when an earlier, interrupted accept of this same booking was just finished instead.
 * `clock` is read right before the claim is written, so slow steps before it never shorten the claim.
 * `inTx` adds checks to the claim; a throw undoes it.
 */
async function claimAccept(
  b: TBookingRow,
  arrivalMinutes: number | null,
  clock: () => Date,
  inTx?: (tx: Tx, claimedAt: Date) => Promise<void>,
): Promise<Date | null> {
  const group = b.groupId ? await prisma.bookingGroup.findUnique({ where: { id: b.groupId } }) : null;
  if (group?.wonBookingId) throw new AppError(httpStatus.CONFLICT, TAKEN_MESSAGE);
  const holder = group?.claimedBookingId ?? (b.acceptClaimedAt ? b.id : null);
  if (holder) {
    const state = await recoverClaim(holder, clock());
    if (state === 'BUSY') throw new AppError(httpStatus.CONFLICT, ACCEPT_RUNNING);
    if (state === 'ACCEPTED') {
      if (holder === b.id) return null;
      throw new AppError(httpStatus.CONFLICT, TAKEN_MESSAGE);
    }
  }
  const claimedAt = clock();
  await prisma.$transaction(async (tx) => {
    if (b.kind === 'NOW') {
      await lockNowJobs(tx, b.creatorId);
      if (await hasNowJob(tx, b.creatorId, claimedAt, b.id)) {
        throw codedError(httpStatus.CONFLICT, 'You are already on a Now job. You can take another one when it ends.', 'ON_NOW_JOB');
      }
    }
    const mine = await tx.booking.updateMany({
      where: { id: b.id, status: 'REQUESTED', acceptClaimedAt: null, expiresAt: { gt: claimedAt } },
      data: { acceptClaimedAt: claimedAt, arrivalMinutes },
    });
    if (mine.count !== 1) throw new AppError(httpStatus.CONFLICT, 'Booking changed, reload and try again');
    await inTx?.(tx, claimedAt);
    if (!b.groupId) return;
    const won = await tx.bookingGroup.updateMany({
      where: { id: b.groupId, wonBookingId: null, claimedBookingId: null },
      data: { claimedBookingId: b.id, claimedAt },
    });
    if (won.count !== 1) throw new AppError(httpStatus.CONFLICT, ACCEPT_RUNNING);
  });
  return claimedAt;
}

/** Capture for a running accept. Frees the claim only on a definite refusal; otherwise recovery decides later. */
async function captureClaimed(b: TBookingRow, paymentIntentId: string, claimedAt: Date) {
  const result = await tryCapture(b, paymentIntentId, claimedAt);
  if (result === 'CAPTURED') return;
  if (result === 'UNKNOWN') {
    throw new AppError(httpStatus.SERVICE_UNAVAILABLE, 'We could not confirm the payment yet. Please check the booking in a few minutes');
  }
  await releaseClaim(b, claimedAt);
  throw new AppError(httpStatus.PAYMENT_REQUIRED, 'Client payment is not confirmed yet');
}

/** Card captured (or paid with credit): the claimed request becomes the booking and wins its group. */
async function finalizeAccept(l: TLoaded, claimedAt: Date, cardCents: number) {
  const { b, creator } = l;
  const startsAt = b.kind === 'NOW' ? new Date(claimedAt.getTime() + (b.arrivalMinutes ?? ARRIVAL_MINUTES.min) * MINUTE) : b.startsAt;
  const paused = await saveStatus(b.id, 'ACCEPTED', async (tx) => {
    await transition(
      tx, b, 'ACCEPTED', creator.userId,
      { acceptedAt: claimedAt, acceptClaimedAt: null, startsAt },
      b.kind === 'NOW' ? { arrivalMinutes: b.arrivalMinutes } : undefined,
      { acceptClaimedAt: claimedAt },
    );
    if (b.groupId) {
      const won = await tx.bookingGroup.updateMany({ where: { id: b.groupId, claimedBookingId: b.id, wonBookingId: null }, data: { wonBookingId: b.id } });
      if (won.count !== 1) throw new AppError(httpStatus.CONFLICT, TAKEN_MESSAGE);
    }
    if (b.chatOfferId) {
      // Cannot fail while the claim is held: cancel, decline and expiry all wait for it.
      const taken = await tx.chatOffer.updateMany({ where: { id: b.chatOfferId, status: 'OPEN' }, data: { status: 'ACCEPTED', acceptedBookingId: b.id } });
      if (taken.count !== 1) throw new AppError(httpStatus.CONFLICT, 'This offer is not open any more');
    }
    await writeLedger(tx, [
      { bookingId: b.id, userId: b.clientId, kind: 'CHARGE', amountCents: cardCents, currency: b.currency, providerRef: b.paymentIntentId, idempotencyKey: `${b.id}:charge` },
      { bookingId: b.id, kind: 'HOLD', amountCents: b.priceCents, currency: b.currency, idempotencyKey: `${b.id}:hold` },
    ]);
    // Only a job that starts now takes the creator off; a booking for later changes nothing today.
    const off = b.kind === 'NOW' ? await tx.creatorProfile.updateMany({ where: { id: creator.id, online: true }, data: PAUSED }) : { count: 0 };
    if (off.count === 0) await tx.creatorProfile.updateMany({ where: { id: creator.id }, data: { nowIgnoredCount: 0 } });
    return off.count > 0;
  });
  if (b.chatOfferId) void tellChatOfferAccepted(b.chatOfferId);
  else announce(l, 'ACCEPTED', creator.userId);
  if (paused) tellSwitchedOff(creator.userId, 'BOOKED');
  if (b.groupId) {
    // The win is saved; a failure here is picked up by the minute job.
    await closeSiblings(b.groupId).catch((err) => logger.error({ err, groupId: b.groupId }, 'closing other requests failed, will retry'));
  }
}

/** A group was won: every other open request moves to TAKEN, its hold is released and its credit returned. */
export async function closeSiblings(groupId: string, now = new Date()): Promise<number> {
  const group = await prisma.bookingGroup.findUnique({ where: { id: groupId } });
  if (!group?.wonBookingId) return 0;
  const open = await prisma.booking.findMany({ where: { groupId, status: 'REQUESTED' }, select: { id: true } });
  let closed = 0;
  for (const { id } of open) {
    try {
      const l = await load(id);
      const seen = (await pendingHoldIds([l.b])).size === 0;
      await fullRefund(l, 'TAKEN', 'BEFORE_ACCEPT', null, { seen, now });
      closed++;
    } catch (err) {
      logger.warn({ err, bookingId: id }, 'taken request not closed yet');
    }
  }
  const left = await prisma.booking.count({ where: { groupId, status: 'REQUESTED' } });
  if (left === 0) await prisma.bookingGroup.updateMany({ where: { id: groupId, closedAt: null }, data: { closedAt: now } });
  return closed;
}

export async function accept(creatorUserId: string, bookingId: string, now = new Date(), input: { arrivalMinutes?: unknown } = {}) {
  const startedAt = Date.now();
  const l = await load(bookingId);
  asCreator(l, creatorUserId);
  await assertCreatorCanSee(l);
  if (l.b.status === 'TAKEN') throw new AppError(httpStatus.CONFLICT, TAKEN_MESSAGE);
  assertTransition(l.b.status, 'ACCEPTED');
  if (l.b.expiresAt.getTime() <= now.getTime()) throw new AppError(httpStatus.CONFLICT, 'This request has expired');
  if (await isBlockedEitherWay(creatorUserId, l.b.clientId)) throw new AppError(httpStatus.CONFLICT, CANNOT_ACCEPT);
  await assertCreatorCanWork(creatorUserId, l.creator);
  // The card is charged here: not for a call that cannot happen yet.
  if (isRemote(l.b.format)) await assertRemoteOpen();
  let arrivalMinutes: number | null = null;
  if (l.b.kind === 'NOW') {
    const parsed = arrivalSchema.safeParse(input.arrivalMinutes);
    if (!parsed.success) {
      throw new AppError(httpStatus.BAD_REQUEST, `Choose when you will arrive, from ${ARRIVAL_MINUTES.min} to ${ARRIVAL_MINUTES.max} minutes`);
    }
    arrivalMinutes = parsed.data;
  }

  const cardCents = await cardPartOf(l.b);
  if (cardCents > 0 && !l.b.paymentIntentId) throw new AppError(httpStatus.PAYMENT_REQUIRED, 'Client payment missing');

  const claimedAt = await claimAccept(l.b, arrivalMinutes, () => new Date(now.getTime() + Date.now() - startedAt));
  if (!claimedAt) return;
  await captureAndFinalize(l, claimedAt, arrivalMinutes, cardCents);
}

/** The steps after a claim: charge the hold, then save the booking as accepted. */
async function captureAndFinalize(l: TLoaded, claimedAt: Date, arrivalMinutes: number | null, cardCents: number) {
  const bookingId = l.b.id;
  const claimed: TLoaded = { ...l, b: { ...l.b, acceptClaimedAt: claimedAt, arrivalMinutes } };
  if (cardCents > 0 && l.b.paymentIntentId) await captureClaimed(claimed.b, l.b.paymentIntentId, claimedAt);

  try {
    await finalizeAccept(claimed, claimedAt, cardCents);
  } catch (err) {
    const current = await prisma.booking.findUnique({ where: { id: bookingId } }).catch(() => null);
    if (current?.acceptedAt) return; // saved after all (recovery finished it, or only the answer was lost)
    if (current && current.status !== 'REQUESTED' && cardCents > 0) {
      // Last resort: the request closed although it was claimed. Give the captured money back.
      await prisma.booking.updateMany({ where: { id: bookingId }, data: { voidPending: true } });
      await refundLateCapture(current).catch((e) => logger.error({ err: e, bookingId }, 'compensating refund failed, will retry'));
    }
    // Still REQUESTED: the claim stays, so nobody else can take the group, and the minute job finishes it.
    throw err;
  }
}

/**
 * A chat offer whose payment is ready becomes an accepted booking, through the same claim, capture and save
 * steps as a normal accept. `inTx` locks and checks the offer inside the claim. Does nothing while the card
 * hold is not confirmed. Safe to call twice: only one call gets the claim.
 */
export async function completeChatOfferPayment(bookingId: string, inTx: (tx: Tx, claimedAt: Date) => Promise<void>, now = new Date()) {
  const startedAt = Date.now();
  const l = await load(bookingId);
  if (!l.b.chatOfferId || l.b.status !== 'REQUESTED' || (await pendingHoldIds([l.b])).size > 0) return;
  const cardCents = await cardPartOf(l.b);
  const claimedAt = await claimAccept(l.b, null, () => new Date(now.getTime() + Date.now() - startedAt), inTx);
  if (claimedAt) await captureAndFinalize(l, claimedAt, null, cardCents);
}

/** Close an unfinished chat offer payment: hold released, credit back. Fails with 409 while it is being captured. */
export async function closeChatOfferPayment(bookingId: string, now = new Date(), inTx?: (tx: Tx) => Promise<void>) {
  const l = await load(bookingId);
  if (l.b.status !== 'REQUESTED') throw new AppError(httpStatus.CONFLICT, 'Booking changed, reload and try again');
  await fullRefund(l, 'EXPIRED', 'BEFORE_ACCEPT', null, { seen: false, now, inTx });
}

export async function decline(creatorUserId: string, bookingId: string) {
  const l = await load(bookingId);
  asCreator(l, creatorUserId);
  await assertCreatorCanSee(l);
  await fullRefund(l, 'DECLINED', 'BEFORE_ACCEPT', creatorUserId, {
    // Any answer ends a run of ignored Now requests.
    inTx: async (tx) => {
      await tx.creatorProfile.updateMany({ where: { id: l.creator.id }, data: { nowIgnoredCount: 0 } });
    },
  });
}

export async function cancelByCreator(creatorUserId: string, bookingId: string, input: TCancelInput = {}) {
  const l = await load(bookingId);
  asCreator(l, creatorUserId);
  assertTransition(l.b.status, 'CANCELLED_BY_CREATOR');
  const cancel = await cleanCancel(creatorUserId, input);
  await fullRefund(l, 'CANCELLED_BY_CREATOR', 'CREATOR_CANCEL', creatorUserId, { countCancel: true, cancel });
}

export async function onTheWay(creatorUserId: string, bookingId: string, now = new Date()) {
  const l = await load(bookingId);
  asCreator(l, creatorUserId);
  assertTransition(l.b.status, 'ON_THE_WAY');
  await assertOnTheWayOpen(l.b, now);
  await saveStatus(bookingId, 'ON_THE_WAY', (tx) => transition(tx, l.b, 'ON_THE_WAY', creatorUserId, {}, undefined, sameStart(l.b)));
  announce(l, 'ON_THE_WAY', creatorUserId);
  await systemNote(bookingId, SYSTEM_TEXT.onTheWay);
}

/** R6: creator enters the client's 4-digit code to start. Locks after CHECKIN_MAX_ATTEMPTS wrong tries. */
export async function checkIn(creatorUserId: string, bookingId: string, code: string, now = new Date()) {
  const l = await load(bookingId);
  asCreator(l, creatorUserId);
  assertTransition(l.b.status, 'STARTED');
  const max = await rule('CHECKIN_MAX_ATTEMPTS');
  if (l.b.checkInLockedAt || l.b.codeAttempts >= max) throw new AppError(httpStatus.LOCKED, 'Check-in is locked. Contact support.');
  // Before the code is looked at, so an early try never counts as a wrong one.
  await assertCheckInOpen(l.b, now);
  if (!sameCode(code, l.b.sessionCode)) {
    const left = Math.max(0, max - l.b.codeAttempts - 1);
    const res = await prisma.booking.updateMany({
      where: { id: bookingId, codeAttempts: l.b.codeAttempts },
      data: { codeAttempts: { increment: 1 }, ...(left === 0 ? { checkInLockedAt: now } : {}) },
    });
    // Another try landed at the same moment: do not report a stale count.
    if (res.count !== 1) throw new AppError(httpStatus.CONFLICT, 'Check-in changed, try again');
    if (left === 0) {
      await systemNote(bookingId, SYSTEM_TEXT.checkInLocked(max));
      const p = { bookingId };
      const body = 'Check-in is locked after too many wrong codes. Contact support from Help in the app.';
      tell(l.b.clientId, 'safety.checkin_locked', p, 'Check-in locked', body);
      tell(creatorUserId, 'safety.checkin_locked', p, 'Check-in locked', body);
      throw new AppError(httpStatus.LOCKED, 'Wrong code. Check-in is locked. Contact support.');
    }
    throw new AppError(httpStatus.BAD_REQUEST, `Wrong code. ${left} tries left.`);
  }
  // The delivery clock starts when the session ends. Lessons and calls have nothing to deliver, so no date.
  const offer = await prisma.offer.findUnique({ where: { id: l.b.offerId } });
  const deliveryDueAt = needsDelivery(offer?.mode, l.b.format) ? await deliveryDueFrom(now, l.b.durationMin) : null;
  await saveStatus(bookingId, 'STARTED', (tx) => transition(tx, l.b, 'STARTED', creatorUserId, { startedAt: now, deliveryDueAt }, undefined, sameStart(l.b)));
  announce(l, 'STARTED', creatorUserId);
  await systemNote(bookingId, SYSTEM_TEXT.checkedIn, SYSTEM_TEXT.started);
}

/** When the creator may mark a client no-show. `startsAt` of an accepted Now booking is accept time + arrival. */
const clientNoShowAt = async (b: TBookingRow) => new Date(b.startsAt.getTime() + (await rule('CLIENT_NO_SHOW_MINUTES')) * MINUTE);

/** What the creator's app shows before marking: the time it opens and the exact amounts. Null when it cannot happen. */
async function clientNoShowInfo(b: TBookingRow) {
  if (b.status !== 'ACCEPTED' && b.status !== 'ON_THE_WAY') return null;
  return { availableAt: await clientNoShowAt(b), priceCents: b.priceCents, feeCents: b.platformFeeCents, payoutCents: b.creatorCents };
}

/**
 * Refund Policy "You do not show up": the creator is at the agreed place and has no code after
 * CLIENT_NO_SHOW_MINUTES. No refund; the creator is paid like on a normal release. Stored as
 * CANCELLED_BY_CLIENT + tier NO_SHOW (a creator no-show is CANCELLED_BY_CREATOR + NO_SHOW), because
 * the session never took place: no review, no tip, no completed booking.
 */
export async function markClientNoShow(creatorUserId: string, bookingId: string, input: { atPlace?: unknown }, now = new Date()) {
  const l = await load(bookingId);
  asCreator(l, creatorUserId);
  assertTransition(l.b.status, 'CANCELLED_BY_CLIENT');
  const info = await clientNoShowInfo(l.b);
  if (!info) throw new AppError(httpStatus.CONFLICT, 'Only an accepted booking can be marked as a client no-show');
  if (input.atPlace !== true) throw new AppError(httpStatus.BAD_REQUEST, 'Confirm that you are at the agreed place');
  if (now.getTime() < info.availableAt.getTime()) throw new AppError(httpStatus.BAD_REQUEST, 'Too early to mark a client no-show');
  const remote = isRemote(l.b.format);
  if (remote) await assertClientMissedCall(l.b, creatorUserId);

  await finish(l, 'CANCELLED_BY_CLIENT', creatorUserId, await releaseSettlement(l.b), {
    data: { cancelledAt: now, cancelledBy: creatorUserId, cancelTier: 'NO_SHOW' },
    meta: { tier: 'NO_SHOW', clientNoShow: true, atPlace: true, startsAt: l.b.startsAt.toISOString(), markedAt: now.toISOString() },
    // A new start time accepted meanwhile means it is too early again.
    guard: { startsAt: l.b.startsAt, startedAt: null },
    ledger: [releaseLine(l.b)],
    paidInFull: true,
    tellAs: {
      note: SYSTEM_TEXT.clientNoShow,
      announce: () => {
        const p = { bookingId };
        tell(l.b.clientId, 'payment.client_no_show', p, 'You were marked as a no-show',
          `Your creator waited ${remote ? 'in the call' : 'at the agreed place'} and did not get your code. This booking is not refunded. If this is wrong, contact support from Help in the app.`);
        tell(creatorUserId, 'payment.client_no_show', p, 'Client no-show recorded',
          'You are paid in full for this booking, less the Makora fee. Your payout is scheduled.');
      },
    },
  });
  return { priceCents: info.priceCents, feeCents: info.feeCents, payoutCents: info.payoutCents };
}

/** Only the creator's own delivery uploads, and no preview that gives away a full file. */
function assertDeliveryFiles(creatorUserId: string, files: NonNullable<TDeliverInput['files']>) {
  const bad = (message: string) => new AppError(httpStatus.BAD_REQUEST, message);
  if (files.length > DELIVERY_MAX_FILES) throw bad(`You can deliver up to ${DELIVERY_MAX_FILES} files`);
  const full = new Set(files.map((f) => f.fileUrl));
  for (const { fileUrl, previewUrl } of files) {
    const urls = previewUrl ? [fileUrl, previewUrl] : [fileUrl];
    if (!urls.every((u) => isOwnMediaUrl(creatorUserId, u, 'delivery'))) throw bad('Upload the files in the app first');
    if (previewUrl && full.has(previewUrl)) throw bad('A preview cannot be the full file');
  }
}

export async function deliver(creatorUserId: string, bookingId: string, input: TDeliverInput, now = new Date()) {
  const l = await load(bookingId);
  asCreator(l, creatorUserId);
  assertTransition(l.b.status, 'DELIVERED');
  const offer = await prisma.offer.findUnique({ where: { id: l.b.offerId } });
  const files = input.files ?? [];
  // A lesson or a call may have nothing to hand over (ADR-0023).
  if (needsDelivery(offer?.mode, l.b.format) && files.length === 0) throw new AppError(httpStatus.BAD_REQUEST, 'Upload at least one file');
  assertDeliveryFiles(creatorUserId, files);
  const note = input.note?.trim() || null;
  const contact = checkContact(note);
  if (contact.blocked) {
    await recordViolation(creatorUserId, 'NOTE', contact.reasons);
    throw new AppError(httpStatus.BAD_REQUEST, contactBlocked('in a note'));
  }
  // A delivery after a change request is a new round; `deliveredAt` moves, so the auto-release clock starts again.
  const redo = l.b.status === 'CHANGES_REQUESTED';
  const used = l.b.changeRounds ?? 0;
  const round = used + 1;
  await saveStatus(bookingId, 'DELIVERED', async (tx) => {
    // Delivering late is fine until the booking is refunded. A request for more time that was never answered is closed.
    await transition(tx, l.b, 'DELIVERED', creatorUserId, { deliveredAt: now, pendingExtensionId: null }, { files: files.length, round }, { changeRounds: used }, { deliveryNote: note, at: now });
    if (l.b.pendingExtensionId) await tx.deliveryExtension.updateMany({ where: { bookingId, status: 'PENDING' }, data: { status: 'CLOSED', answeredAt: now } });
    for (const f of files) {
      await tx.delivery.create({ data: { bookingId, fileUrl: f.fileUrl, previewUrl: f.previewUrl ?? null, round } });
    }
    if (redo) await tx.changeRequest.updateMany({ where: { bookingId, round: used, answeredAt: null }, data: { answeredAt: now } });
  });
  moderateUploads(creatorUserId, files.flatMap((f) => [f.fileUrl, f.previewUrl]), 'delivery');
  previewsSoon();
  if (redo) {
    tell(l.b.clientId, 'booking.delivered', { bookingId, round }, 'New version delivered',
      'Your creator sent a new version. Approve it, ask for a change or report a problem before payment releases.');
  } else announce(l, 'DELIVERED', creatorUserId);
  await systemNote(bookingId, redo ? SYSTEM_TEXT.redelivered : SYSTEM_TEXT.delivered);
  return { status: 'DELIVERED' as const, round, deliveredAt: now };
}

// ---------- money exits (also used by admin and jobs) ----------

/** The creator is paid in full less the fee fixed at booking time. Fails when the booking was not fully paid. */
async function releaseSettlement(b: TBookingRow): Promise<TSettlement> {
  const paid = await paidOf(prisma, b);
  if (totalPaid(paid) !== b.priceCents) {
    throw new Error(`Booking ${b.id} paid ${totalPaid(paid)} but price is ${b.priceCents}`);
  }
  return { toCardCents: 0, toCreditCents: 0, platformFeeCents: b.platformFeeCents, toCreatorCents: b.creatorCents };
}

const releaseLine = (b: TBookingRow): TLedgerInput => ({
  bookingId: b.id, kind: 'RELEASE', amountCents: b.priceCents, currency: b.currency, idempotencyKey: `${b.id}:release`,
});

/** Release to the creator: client approved, auto-release, or admin closes a dispute for the creator. */
export async function releaseBooking(bookingId: string, actorId: string | null, opts: { deliveredBy?: Date } = {}) {
  const l = await load(bookingId);
  assertTransition(l.b.status, 'RELEASED');
  await finish(l, 'RELEASED', actorId, await releaseSettlement(l.b), {
    data: { releasedAt: new Date() },
    // Auto-release: a newer delivery restarted the clock, so this one is not due any more.
    ...(opts.deliveredBy ? { guard: { deliveredAt: { lte: opts.deliveredBy } } } : {}),
    countComplete: true,
    ledger: [releaseLine(l.b)],
  });
}

/**
 * Admin refund of a disputed booking. `refundCents` defaults to the full price; the rest goes to the creator
 * less the normal fee. The client never gets more than they paid themselves: a discount returns to Makora. `asCredit` gives Makora credit instead of a card refund.
 */
export async function refundBooking(bookingId: string, opts: { actorId: string | null; refundCents?: number; asCredit?: boolean }) {
  const l = await load(bookingId);
  assertTransition(l.b.status, 'REFUNDED');
  // As before the no-delivery refund existed: only a disputed booking. An awaited delivery is refunded by refundUndelivered.
  if (l.b.status !== 'DISPUTED') throw new AppError(httpStatus.CONFLICT, 'Booking is not disputed');
  const paid = await paidOf(prisma, l.b);
  const total = totalPaid(paid);
  const s = settle(paid, opts.refundCents ?? total, await feeRate(), opts.asCredit ?? false);
  const split = splitNotices(s, paid.cardCents + paid.creditCents);
  await finish(l, 'REFUNDED', opts.actorId, s, {
    meta: { refundCents: opts.refundCents ?? total, asCredit: !!opts.asCredit },
    ...(split ? {
      tellAs: {
        announce: () => {
          tell(l.b.clientId, 'payment.dispute_resolved', { bookingId }, 'Report decided', split.client);
          tell(l.creator.userId, 'payment.dispute_resolved', { bookingId }, 'Report decided', split.creator);
        },
      },
    } : {}),
  });
  return s;
}

/** The no-delivery refund is the only way to REFUNDED while a delivery is awaited, so its event marks a booking refunded this way. */
const undeliveredRefundEvent = (bookingId: string) => prisma.bookingEvent.findFirst({ where: { bookingId, from: { in: AWAITING_DELIVERY }, to: 'REFUNDED' } });

/** Why and how much, for a booking refunded because nothing was delivered in time. Null for every other booking. */
export async function noDeliveryRefundOf(b: Pick<TBookingRow, 'id' | 'status'>) {
  if (b.status !== 'REFUNDED') return null;
  const e = await undeliveredRefundEvent(b.id);
  if (!e) return null;
  const m = (e.meta ?? {}) as { settlement?: TSettlement; deliveryDueAt?: string; auto?: boolean };
  const toCardCents = m.settlement?.toCardCents ?? 0;
  const toCreditCents = m.settlement?.toCreditCents ?? 0;
  return { refundedAt: e.at ?? null, deliveryDueAt: m.deliveryDueAt ?? null, auto: !!m.auto, toCardCents, toCreditCents, refundCents: toCardCents + toCreditCents };
}

/**
 * No delivery: the due date passed and nothing was delivered, so the client gets everything back and the creator
 * gets nothing. Asked by the client, or by the job (`auto`) DELIVERY_REFUND_GRACE_DAYS after the due date.
 * The status change locks the row and is guarded by STARTED and the due date, so a delivery, more time given or
 * a second refund at the same moment cannot also move money. Asking again after the refund answers the same, once paid.
 */
export async function refundUndelivered(bookingId: string, opts: { clientId?: string; auto?: boolean; now?: Date } = {}) {
  const now = opts.now ?? new Date();
  const l = await load(bookingId);
  if (opts.clientId) asClient(l, opts.clientId);
  const repeat = async () => {
    const e = await undeliveredRefundEvent(bookingId);
    const s = (e?.meta as { settlement?: TSettlement } | null)?.settlement;
    return e ? { status: 'REFUNDED' as const, toCardCents: s?.toCardCents ?? 0, toCreditCents: s?.toCreditCents ?? 0, alreadyRefunded: true } : null;
  };
  if (l.b.status === 'REFUNDED') {
    const done = await repeat();
    if (done) return done;
  }
  if (!awaitsDelivery(l.b) || !l.b.deliveryDueAt) {
    throw codedError(httpStatus.CONFLICT, 'A refund for no delivery is possible only while the delivery is overdue', 'NOT_OVERDUE');
  }
  if (!isOverdue(l.b, now)) throw codedError(httpStatus.CONFLICT, 'The delivery is not overdue yet', 'NOT_OVERDUE');
  if (opts.auto) {
    const graceEnd = l.b.deliveryDueAt.getTime() + (await rule('DELIVERY_REFUND_GRACE_DAYS')) * 24 * HOUR;
    if (now.getTime() < graceEnd) throw codedError(httpStatus.CONFLICT, 'The automatic refund is not due yet', 'NOT_OVERDUE');
  }
  const paid = await paidOf(prisma, l.b);
  const s = settle(paid, totalPaid(paid), await feeRate());
  if (s.toCreatorCents !== 0 || s.platformFeeCents !== 0) throw new Error(`Booking ${bookingId}: a no-delivery refund must return everything`);
  const actorId = opts.clientId ?? null;
  const p = { bookingId };
  try {
    await finish(l, 'REFUNDED', actorId, s, {
      data: { pendingExtensionId: null },
      meta: { noDelivery: true, auto: !!opts.auto, deliveryDueAt: l.b.deliveryDueAt.toISOString() },
      // A new due date (extension accepted, more time given) means it is not overdue any more.
      guard: { deliveryDueAt: l.b.deliveryDueAt },
      inTx: async (tx) => {
        await tx.deliveryExtension.updateMany({ where: { bookingId, status: 'PENDING' }, data: { status: 'CLOSED', answeredAt: now } });
      },
      tellAs: {
        note: SYSTEM_TEXT.noDeliveryRefund,
        announce: () => {
          if (s.toCardCents + s.toCreditCents === 0) tell(l.b.clientId, 'payment.no_delivery_refund', p, 'Booking closed', 'Nothing was delivered in time, so this booking is closed. You were not charged.');
          else tell(l.b.clientId, 'payment.no_delivery_refund', p, 'Refund on its way',
            opts.auto ? 'Your creator did not deliver in time, so we refunded this booking in full.' : 'This booking is refunded in full because nothing was delivered in time.');
          tell(l.creator.userId, 'payment.no_delivery_refund', p, 'Booking refunded',
            'Nothing was delivered by the due date, so the client was refunded in full. There is no payout for this booking.');
        },
      },
    });
  } catch (err) {
    // Lost a race against the same refund: answer like a repeat. Anything else (delivered, new date) stays an error.
    const done = err instanceof AppError && err.statusCode === httpStatus.CONFLICT ? await repeat() : null;
    if (done) return done;
    throw err;
  }
  await systemNote(bookingId, SYSTEM_TEXT.noDeliveryRefund);
  return { status: 'REFUNDED' as const, toCardCents: s.toCardCents, toCreditCents: s.toCreditCents, alreadyRefunded: false };
}

/**
 * Webhook: Stripe confirmed the card authorisation. Records a HOLD memo line (once per booking)
 * and only then tells the creator. Returns false if nothing changed.
 */
export async function confirmCardHold(paymentIntentId: string, amountCapturableCents: number, now = new Date()) {
  const b = await prisma.booking.findUnique({ where: { paymentIntentId } });
  if (!b) return false;
  if (b.status !== 'REQUESTED') {
    if (!b.acceptedAt) await releaseLateHold(b.id, now);
    return false;
  }
  const cardCents = await cardPartOf(b);
  if (amountCapturableCents !== cardCents) {
    logger.error({ bookingId: b.id, amountCapturableCents, cardCents }, 'card hold amount does not match booking');
    return false;
  }
  // The creator hears about it only now, so the clock of a Now request starts now.
  const clock = b.kind === 'NOW' ? { requestedAt: now, expiresAt: await deadlineFor('NOW', null, now) } : {};
  const result = await prisma.$transaction(async (tx) => {
    const n = await writeLedger(tx, [
      { bookingId: b.id, userId: b.clientId, kind: 'HOLD', amountCents: cardCents, currency: b.currency, providerRef: paymentIntentId, idempotencyKey: cardHoldKey(b.id) },
    ]);
    if (n === 0) return 'REPLAY' as const;
    const open = await tx.booking.updateMany({ where: { id: b.id, status: 'REQUESTED' }, data: { ...clock, updatedAt: now } });
    return open.count === 1 ? ('OPEN' as const) : ('CLOSED' as const);
  });
  if (result === 'REPLAY') return false;
  if (result === 'CLOSED') {
    await releaseLateHold(b.id, now);
    return true;
  }
  if (b.chatOfferId) {
    await finishPaidChatOffer(b.id, now);
    return true;
  }
  const group = b.groupId ? await prisma.bookingGroup.findUnique({ where: { id: b.groupId } }) : null;
  if (group?.wonBookingId) {
    await closeSiblings(group.id, now); // another creator already won
    return true;
  }
  const creator = await prisma.creatorProfile.findUnique({ where: { id: b.creatorId } });
  if (creator) tellCreatorOfRequest(creator.userId, { ...b, ...clock }, now);
  return true;
}

/** Webhook: the card hold failed or was cancelled before accept. Booking is cancelled, credit spent comes back. */
export async function cancelUnpaidBooking(paymentIntentId: string, reason: string, now = new Date()) {
  const found = await prisma.booking.findUnique({ where: { paymentIntentId } });
  if (!found || found.status !== 'REQUESTED') return false;
  const l = await load(found.id);
  const s = quoteCancellation('BEFORE_ACCEPT', await paidOf(prisma, l.b), { feeRate: await feeRate(), lateRefundRate: 0, creditServiceRate: 0 });
  await finish(l, 'CANCELLED_BY_CLIENT', null, s, {
    data: { cancelledAt: now, cancelledBy: null, cancelTier: 'BEFORE_ACCEPT' },
    meta: { tier: 'BEFORE_ACCEPT', source: 'stripe', reason },
  });
  return true;
}

/** A Now request the creator saw and did not answer. NOW_IGNORED_LIMIT in a row turns "Available now" off. */
async function countIgnored(tx: Tx, creatorId: string, limit: number): Promise<boolean> {
  await tx.creatorProfile.updateMany({ where: { id: creatorId }, data: { nowIgnoredCount: { increment: 1 } } });
  const off = await tx.creatorProfile.updateMany({
    where: { id: creatorId, online: true, nowIgnoredCount: { gte: Math.max(1, limit) } },
    data: switchOff('IGNORED'),
  });
  return off.count > 0;
}

/** Expiry job: no reply in time. The card hold is released; nothing was charged, so nothing is refunded. */
export async function expireBooking(bookingId: string, now = new Date()) {
  const l = await load(bookingId);
  if (l.b.status !== 'REQUESTED' || l.b.expiresAt.getTime() > now.getTime()) return false;
  const group = l.b.groupId ? await prisma.bookingGroup.findUnique({ where: { id: l.b.groupId } }) : null;
  if (group?.wonBookingId) {
    await closeSiblings(group.id, now); // taken, not ignored
    return false;
  }
  const seen = (await pendingHoldIds([l.b])).size === 0;
  const limit = await rule('NOW_IGNORED_LIMIT');
  let switchedOff = false;
  await fullRefund(l, 'EXPIRED', 'BEFORE_ACCEPT', null, {
    now,
    seen,
    // A hold confirmed meanwhile restarts the clock: then this is not due any more.
    guard: { expiresAt: { lte: now } },
    inTx: async (tx) => {
      // On another Now job they cannot accept, so that is not ignoring it.
      if (seen && l.b.kind === 'NOW' && !(await hasNowJob(tx, l.creator.id, now, l.b.id))) switchedOff = await countIgnored(tx, l.creator.id, limit);
    },
  });
  if (switchedOff) tellSwitchedOff(l.creator.userId, 'IGNORED');
  return true;
}

// ---------- reads ----------

/** Who the other side is and which service was booked. Public fields only (no email, no exact place). */
async function withCounterparts(rows: TBookingRow[], viewer: 'client' | 'creator') {
  if (rows.length === 0) return [];
  const creators = await prisma.creatorProfile.findMany({
    where: { id: { in: [...new Set(rows.map((r) => r.creatorId))] } },
    select: { id: true, userId: true, displayName: true },
  });
  const userIds = viewer === 'client' ? creators.map((c) => c.userId) : [...new Set(rows.map((r) => r.clientId))];
  const users = await prisma.user.findMany({ where: { id: { in: userIds } }, select: { id: true, handle: true, displayName: true, avatarUrl: true } });
  const userById = new Map(users.map((u) => [u.id, u]));
  const creatorById = new Map(creators.map((c) => [c.id, c]));
  const areas = viewer === 'creator' && creators[0] ? await clientAreas(creators[0].userId, rows) : new Map<string, TClientArea>();
  return rows.map((b) => {
    const c = creatorById.get(b.creatorId);
    const u = userById.get(viewer === 'client' ? (c?.userId ?? '') : b.clientId);
    return {
      offerTitle: b.offerTitle,
      durationMin: b.durationMin,
      format: b.format,
      counterpart: {
        displayName: (viewer === 'client' ? c?.displayName : null) ?? u?.displayName ?? null,
        handle: u?.handle ?? null,
        avatarUrl: u?.avatarUrl ?? null,
      },
      ...(viewer === 'creator' ? (areas.get(b.id) ?? NO_AREA) : {}),
    };
  });
}

/** ADR-0019: what the client's waiting screen needs. Empty group for SCHEDULED. */
async function groupInfo(b: TBookingRow) {
  const requestedAt = b.requestedAt ?? b.createdAt;
  if (b.kind !== 'NOW' || !b.groupId) return { requestedAt, canAskAnother: false, suggestAnotherAt: null, group: [] };
  const [group, rows, askMax, suggestAfter] = await Promise.all([
    prisma.bookingGroup.findUnique({ where: { id: b.groupId } }),
    prisma.booking.findMany({ where: { groupId: b.groupId }, orderBy: { createdAt: 'asc' } }),
    rule('REQUEST_ASK_MAX'),
    rule('REQUEST_SUGGEST_AFTER_MIN'),
  ]);
  const open = rows.filter((r) => r.status === 'REQUESTED');
  const canAskAnother = !group?.wonBookingId && open.length > 0 && open.length < askMax;
  // Counted from the newest open request, so asking someone else restarts the wait.
  const newest = Math.max(...open.map((r) => (r.requestedAt ?? r.createdAt).getTime()));
  const [extras, cards] = await Promise.all([withCounterparts(rows, 'client'), cardPartsOf(rows)]);
  return {
    requestedAt,
    canAskAnother,
    suggestAnotherAt: canAskAnother ? new Date(newest + suggestAfter * MINUTE) : null,
    group: rows.map((r, i) => ({ id: r.id, status: r.status, expiresAt: r.expiresAt, priceCents: r.priceCents, cardCents: cards.get(r.id) ?? r.priceCents, ...extras[i] })),
  };
}

export async function getBooking(userId: string, bookingId: string) {
  const l = await load(bookingId);
  const viewer = l.b.clientId === userId ? 'client' : l.creator.userId === userId ? 'creator' : null;
  if (!viewer) throw new AppError(httpStatus.FORBIDDEN, 'Not your booking');
  const pending = (await pendingHoldIds([l.b])).size > 0;
  if (viewer === 'creator') await assertCreatorCanSee(l);
  const [deliveries, changeRequests, deliveryNotes] = await Promise.all([
    prisma.delivery.findMany({ where: { bookingId }, orderBy: { createdAt: 'asc' } }),
    changeRequestsOf(bookingId),
    deliveryNotesOf(bookingId),
  ]);
  // The full file (the download) opens for the client only once payment is released. The creator always sees their own files.
  const unlocked = viewer === 'creator' || l.b.status === 'RELEASED';
  const [extra] = await withCounterparts([l.b], viewer);
  return {
    ...(await viewFor(l.b, viewer)),
    ...(viewer === 'client' ? { paymentPending: pending, cardCents: await cardPartOf(l.b), myReview: await myReviewOf(l.b), moneyBack: await moneyBackOf(l.b), autoReleaseHours: await rule('AUTO_RELEASE_HOURS'), ...(await groupInfo(l.b)) } : { clientNoShow: await clientNoShowInfo(l.b), myReview: await creatorReviewOf(bookingId, userId) }),
    ...extra,
    deliveries: await deliveriesOut(deliveries, unlocked),
    downloadsUnlocked: unlocked,
    changeRequests,
    deliveryNotes,
    /** Set only when the booking was refunded because nothing was delivered by the due date. */
    noDeliveryRefund: await noDeliveryRefundOf(l.b),
    /** Set only when a report ended in a split: what the client got back. Null on a full refund. */
    partialRefundCents: await partialRefundCentsOf(l.b),
    /** The creator's user id: the app's creator profile route takes it. */
    creatorUserId: l.creator.userId,
  };
}

export async function listBookings(userId: string, as: 'client' | 'creator', page = 1, limit = 20) {
  let where: Prisma.BookingWhereInput;
  if (as === 'client') where = { clientId: userId, OR: [{ chatOfferId: null }, { acceptedAt: { not: null } }] };
  else {
    const creator = await prisma.creatorProfile.findUnique({ where: { userId } });
    if (!creator) return { data: [], total: 0 };
    where = { creatorId: creator.id, ...SEEN_BY_CREATOR };
  }
  const [rows, total] = await Promise.all([
    prisma.booking.findMany({ where, orderBy: { startsAt: 'desc' }, skip: (page - 1) * limit, take: limit }),
    prisma.booking.count({ where }),
  ]);
  const extras = await withCounterparts(rows, as);
  const pending = as === 'client' ? await pendingHoldIds(rows) : new Set<string>();
  const cards = as === 'client' ? await cardPartsOf(rows) : new Map<string, number>();
  const views = await Promise.all(rows.map((b) => viewFor(b, as)));
  return {
    data: rows.map((b, i) => ({ ...views[i], ...(as === 'client' ? { paymentPending: pending.has(b.id), cardCents: cards.get(b.id) ?? b.priceCents } : {}), ...extras[i] })),
    total,
  };
}
