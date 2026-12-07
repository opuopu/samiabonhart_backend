import { randomInt, randomUUID, timingSafeEqual } from 'crypto';
import httpStatus from 'http-status';
import type { Prisma } from '../../../generated/prisma/client';
import AppError from '../../errors/AppError';
import { checkContact, CONTACT_BLOCKED_MESSAGE } from '../../lib/contactBlocker';
import { logger } from '../../lib/logger';
import { prisma } from '../../lib/prisma';
import { checkPromo, claimPromo, creditBalance, TCheckedPromo } from '../Credit/credit.service';
import { settlementEntries, TLedgerInput, writeLedger } from '../Payment/payment.ledger';
import { getPaymentProvider } from '../Payment/payment.provider';
import { ACTIVE_STATUSES, TBookingStatus } from './booking.constant';
import { assertTransition } from './booking.machine';
import { clientCancelTier, quoteCancellation, settle, splitPrice, TCancelTier, TPaid, TSettlement } from './booking.money';
import { rule } from './booking.rules';
import type { TDeliverInput, TRequestInput } from './booking.validation';

type Tx = Prisma.TransactionClient;
const HOUR = 3_600_000;

type TBookingRow = NonNullable<Awaited<ReturnType<typeof prisma.booking.findUnique>>>;
type TCreatorRow = NonNullable<Awaited<ReturnType<typeof prisma.creatorProfile.findUnique>>>;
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

/** Status change guarded by the current status (safe against races and job re-runs), plus a BookingEvent. */
async function transition(
  tx: Tx,
  b: { id: string; status: TBookingStatus },
  to: TBookingStatus,
  actorId: string | null,
  data: Prisma.BookingUncheckedUpdateManyInput = {},
  meta?: Record<string, unknown>,
) {
  assertTransition(b.status, to);
  const res = await tx.booking.updateMany({ where: { id: b.id, status: b.status }, data: { ...data, status: to } });
  if (res.count !== 1) throw new AppError(httpStatus.CONFLICT, 'Booking changed, reload and try again');
  await tx.bookingEvent.create({
    data: { bookingId: b.id, from: b.status, to, actorId, meta: (meta ?? undefined) as Prisma.InputJsonValue | undefined },
  });
}

/** What the client actually paid: captured card + Makora credit spent. */
async function paidOf(db: Tx, bookingId: string): Promise<TPaid> {
  const rows = await db.ledgerEntry.findMany({ where: { bookingId, kind: { in: ['CHARGE', 'CREDIT_SPEND'] } } });
  let cardCents = 0;
  let creditCents = 0;
  for (const r of rows) {
    if (r.kind === 'CHARGE') cardCents += r.amountCents;
    else creditCents += r.amountCents;
  }
  return { cardCents, creditCents };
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

/**
 * Close a booking and move the money per `s`. Provider calls run first with one idempotency
 * key per booking ("settle"), so a booking can only ever be refunded once at Stripe.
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
  } = {},
) {
  const { b, creator } = l;
  assertTransition(b.status, to);
  const provider = getPaymentProvider();
  const captured = b.status !== 'REQUESTED';

  let refundRef: string | null = null;
  if (b.paymentIntentId && !captured) {
    try {
      await provider.cancel(b.paymentIntentId, `${b.id}:void`);
    } catch (err) {
      // Nothing was captured; an already-cancelled or never-confirmed intent is fine.
      logger.warn({ err, bookingId: b.id }, 'payment intent cancel failed');
    }
  }
  if (s.toCardCents > 0) {
    if (!b.paymentIntentId) throw new Error(`Booking ${b.id} has card refund but no payment intent`);
    const r = await provider.refund({ paymentIntentId: b.paymentIntentId, amountCents: s.toCardCents, idempotencyKey: `${b.id}:settle:refund` });
    refundRef = r.id;
  }

  const payoutAt = new Date(Date.now() + (await rule('PAYOUT_DELAY_HOURS')) * HOUR);
  await prisma.$transaction(async (tx) => {
    await transition(tx, b, to, actorId, extra.data, { ...extra.meta, settlement: s });
    if (s.toCreditCents > 0) {
      await tx.creditEntry.create({
        data: { userId: b.clientId, amountCents: s.toCreditCents, reason: `booking:${to.toLowerCase()}`, bookingId: b.id },
      });
    }
    await writeLedger(
      tx,
      settlementEntries({ id: b.id, clientId: b.clientId, creatorUserId: creator.userId, currency: b.currency }, s, 'settle', {
        refundRef,
        payoutAt,
      }).concat(extra.ledger ?? []),
    );
    if (extra.countCancel) await tx.creatorProfile.update({ where: { id: creator.id }, data: { cancelCount: { increment: 1 } } });
    if (extra.countComplete) await tx.creatorProfile.update({ where: { id: creator.id }, data: { completedCount: { increment: 1 } } });
  });
}

async function fullRefund(l: TLoaded, to: TBookingStatus, tier: TCancelTier, actorId: string | null, countCancel = false) {
  const paid = await paidOf(prisma, l.b.id);
  const rates = { feeRate: await feeRate(), lateRefundRate: 0, creditServiceRate: 0 };
  const s = quoteCancellation(tier, paid, rates);
  await finish(l, to, actorId, s, {
    // Declined and expired are not cancellations; only creator cancel / no-show record a tier.
    data: to === 'CANCELLED_BY_CREATOR' ? { cancelledAt: new Date(), cancelledBy: actorId, cancelTier: tier } : {},
    meta: { tier },
    countCancel,
  });
}

/** Booking as one party sees it: the creator never sees the check-in code, nor the exact place before accept. */
export function viewFor(b: TBookingRow, viewer: 'client' | 'creator') {
  const { sessionCode, paymentIntentId, ...rest } = b;
  void paymentIntentId;
  if (viewer === 'client') return { ...rest, sessionCode };
  return { ...rest, placeText: b.acceptedAt ? b.placeText : null };
}

// ---------- client actions ----------

export async function requestBooking(clientId: string, input: TRequestInput) {
  const now = new Date();
  const offer = await prisma.offer.findUnique({ where: { id: input.offerId } });
  if (!offer || !offer.active) throw new AppError(httpStatus.NOT_FOUND, 'Service not found');
  const creator = await prisma.creatorProfile.findUnique({ where: { id: offer.creatorId } });
  if (!creator || creator.status !== 'APPROVED') throw new AppError(httpStatus.BAD_REQUEST, 'Creator is not taking bookings');
  if (creator.userId === clientId) throw new AppError(httpStatus.BAD_REQUEST, 'You cannot book yourself');

  const startsAt = new Date(input.startsAt);
  if (startsAt.getTime() <= now.getTime()) throw new AppError(httpStatus.BAD_REQUEST, 'Start time must be in the future');
  if (checkContact(input.brief).blocked || checkContact(input.placeText).blocked) {
    throw new AppError(httpStatus.BAD_REQUEST, CONTACT_BLOCKED_MESSAGE);
  }

  const active = await prisma.booking.count({ where: { clientId, status: { in: ACTIVE_STATUSES } } });
  if (active > 0) throw new AppError(httpStatus.CONFLICT, 'You already have an active booking');

  const priceCents = offer.priceCents;
  const { platformFeeCents, creatorCents } = splitPrice(priceCents, await feeRate());
  const ttlHours = await rule('REQUEST_TTL_HOURS');
  const expiresAt = new Date(Math.min(now.getTime() + ttlHours * HOUR, startsAt.getTime()));

  // Work out credit before charging, so the payment intent has the right amount.
  let promo: TCheckedPromo | null = null;
  if (input.promoCode) promo = await checkPromo(prisma, clientId, input.promoCode, priceCents, now);
  const wallet = await creditBalance(prisma, clientId);
  const usable = wallet + (promo?.discountCents ?? 0);
  const creditCents = input.useCredit ? Math.min(usable, priceCents) : Math.min(promo?.discountCents ?? 0, priceCents);
  const cardCents = priceCents - creditCents;

  const id = randomUUID();
  const provider = getPaymentProvider();
  const pi =
    cardCents > 0
      ? await provider.createPaymentIntent({ bookingId: id, amountCents: cardCents, currency: offer.currency, idempotencyKey: `${id}:pi` })
      : null;

  try {
    const booking = await prisma.$transaction(async (tx) => {
      if (promo) await claimPromo(tx, clientId, promo);
      if (creditCents > 0 && (await creditBalance(tx, clientId)) < creditCents) {
        throw new AppError(httpStatus.CONFLICT, 'Your credit changed, try again');
      }
      const created = await tx.booking.create({
        data: {
          id,
          clientId,
          creatorId: creator.id,
          offerId: offer.id,
          startsAt,
          whereKind: input.whereKind,
          placeText: input.placeText ?? null,
          platforms: input.platforms ?? [],
          vibes: input.vibes ?? [],
          brief: input.brief ?? null,
          portfolioConsent: input.portfolioConsent ?? false,
          priceCents,
          platformFeeCents,
          creatorCents,
          currency: offer.currency,
          sessionCode: newSessionCode(),
          paymentIntentId: pi?.id ?? null,
          promoCodeId: promo?.id ?? null,
          expiresAt,
        },
      });
      if (creditCents > 0) {
        await tx.creditEntry.create({ data: { userId: clientId, amountCents: -creditCents, reason: 'booking:spend', bookingId: id } });
        await writeLedger(tx, [
          { bookingId: id, userId: clientId, kind: 'CREDIT_SPEND', amountCents: creditCents, currency: offer.currency, idempotencyKey: `${id}:credit_spend` },
        ]);
      }
      await tx.bookingEvent.create({ data: { bookingId: id, from: null, to: 'REQUESTED', actorId: clientId } });
      return created;
    });
    return { booking: viewFor(booking, 'client'), clientSecret: pi?.clientSecret ?? null, cardCents, creditCents };
  } catch (err) {
    if (pi) await provider.cancel(pi.id, `${id}:void`).catch(() => undefined);
    throw err;
  }
}

export async function quoteClientCancel(clientId: string, bookingId: string, now = new Date()) {
  const l = await load(bookingId);
  asClient(l, clientId);
  assertTransition(l.b.status, 'CANCELLED_BY_CLIENT');
  const tier = clientCancelTier(l.b.status, l.b.startsAt, now, await rule('CANCEL_FREE_WINDOW_HOURS'));
  const paid = await paidOf(prisma, bookingId);
  // Before accept the card is only authorised, so "paid" there is credit only; show the card as coming back too.
  const shown = tier === 'BEFORE_ACCEPT' ? { ...paid, cardCents: l.b.priceCents - paid.creditCents } : paid;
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
  const paid = await paidOf(prisma, bookingId);
  const s = quoteCancellation(tier, paid, {
    feeRate: await feeRate(),
    lateRefundRate: await rule('CANCEL_LATE_REFUND_RATE'),
    creditServiceRate: await rule('CANCEL_CREDIT_SERVICE_RATE'),
  });
  await finish(l, 'CANCELLED_BY_CLIENT', clientId, s, {
    data: { cancelledAt: now, cancelledBy: clientId, cancelTier: tier },
    meta: { tier },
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
  await fullRefund(l, 'CANCELLED_BY_CREATOR', 'NO_SHOW', clientId, true);
}

export async function approve(clientId: string, bookingId: string) {
  const l = await load(bookingId);
  asClient(l, clientId);
  await releaseBooking(bookingId, clientId);
}

/** BOOK-11: report a problem. Pauses payment until an admin decides. */
export async function openDispute(actorId: string | null, bookingId: string, reason: string, opts: { asClientId?: string; now?: Date } = {}) {
  if (opts.asClientId && checkContact(reason).blocked) throw new AppError(httpStatus.BAD_REQUEST, CONTACT_BLOCKED_MESSAGE);
  const l = await load(bookingId);
  if (opts.asClientId) asClient(l, opts.asClientId);
  assertTransition(l.b.status, 'DISPUTED');
  if (opts.asClientId && l.b.status === 'DELIVERED' && l.b.deliveredAt) {
    const windowEnd = l.b.deliveredAt.getTime() + (await rule('AUTO_RELEASE_HOURS')) * HOUR;
    if ((opts.now ?? new Date()).getTime() > windowEnd) throw new AppError(httpStatus.BAD_REQUEST, 'The report window has closed');
  }
  await prisma.$transaction((tx) => transition(tx, l.b, 'DISPUTED', actorId, {}, { reason }));
}

// ---------- creator actions ----------

async function assertCreatorCanWork(userId: string, creator: TCreatorRow) {
  const user = await prisma.user.findUnique({ where: { id: userId } });
  if (!user || user.idStatus !== 'VERIFIED') throw new AppError(httpStatus.FORBIDDEN, 'Verify your ID before accepting bookings');
  if (!creator.payoutReady || !creator.payoutAccountRef) {
    throw new AppError(httpStatus.FORBIDDEN, 'Add payout details before accepting bookings');
  }
}

export async function accept(creatorUserId: string, bookingId: string, now = new Date()) {
  const l = await load(bookingId);
  asCreator(l, creatorUserId);
  assertTransition(l.b.status, 'ACCEPTED');
  if (l.b.expiresAt.getTime() <= now.getTime()) throw new AppError(httpStatus.CONFLICT, 'This request has expired');
  await assertCreatorCanWork(creatorUserId, l.creator);

  const paid = await paidOf(prisma, bookingId);
  const cardCents = l.b.priceCents - paid.creditCents;
  const provider = getPaymentProvider();
  if (cardCents > 0) {
    if (!l.b.paymentIntentId) throw new AppError(httpStatus.PAYMENT_REQUIRED, 'Client payment missing');
    try {
      await provider.capture(l.b.paymentIntentId, `${bookingId}:capture`);
    } catch (err) {
      logger.warn({ err, bookingId }, 'capture failed');
      throw new AppError(httpStatus.PAYMENT_REQUIRED, 'Client payment is not confirmed yet');
    }
  }

  try {
    await prisma.$transaction(async (tx) => {
      await transition(tx, l.b, 'ACCEPTED', creatorUserId, { acceptedAt: now });
      await writeLedger(tx, [
        { bookingId, userId: l.b.clientId, kind: 'CHARGE', amountCents: cardCents, currency: l.b.currency, providerRef: l.b.paymentIntentId, idempotencyKey: `${bookingId}:charge` },
        { bookingId, kind: 'HOLD', amountCents: l.b.priceCents, currency: l.b.currency, idempotencyKey: `${bookingId}:hold` },
      ]);
    });
  } catch (err) {
    // Lost a race (e.g. expired meanwhile): give the captured money back.
    if (cardCents > 0 && l.b.paymentIntentId) {
      await provider
        .refund({ paymentIntentId: l.b.paymentIntentId, amountCents: cardCents, idempotencyKey: `${bookingId}:settle:refund` })
        .catch((e) => logger.error({ err: e, bookingId }, 'compensating refund failed'));
    }
    throw err;
  }
}

export async function decline(creatorUserId: string, bookingId: string) {
  const l = await load(bookingId);
  asCreator(l, creatorUserId);
  await fullRefund(l, 'DECLINED', 'BEFORE_ACCEPT', creatorUserId);
}

export async function cancelByCreator(creatorUserId: string, bookingId: string) {
  const l = await load(bookingId);
  asCreator(l, creatorUserId);
  await fullRefund(l, 'CANCELLED_BY_CREATOR', 'CREATOR_CANCEL', creatorUserId, true);
}

export async function onTheWay(creatorUserId: string, bookingId: string) {
  const l = await load(bookingId);
  asCreator(l, creatorUserId);
  await prisma.$transaction((tx) => transition(tx, l.b, 'ON_THE_WAY', creatorUserId));
}

/** R6: creator enters the client's 4-digit code to start. Locks after CHECKIN_MAX_ATTEMPTS wrong tries. */
export async function checkIn(creatorUserId: string, bookingId: string, code: string, now = new Date()) {
  const l = await load(bookingId);
  asCreator(l, creatorUserId);
  assertTransition(l.b.status, 'STARTED');
  const max = await rule('CHECKIN_MAX_ATTEMPTS');
  if (l.b.checkInLockedAt || l.b.codeAttempts >= max) throw new AppError(httpStatus.LOCKED, 'Check-in is locked. Contact support.');
  if (!sameCode(code, l.b.sessionCode)) {
    const left = Math.max(0, max - l.b.codeAttempts - 1);
    await prisma.booking.updateMany({
      where: { id: bookingId, codeAttempts: l.b.codeAttempts },
      data: { codeAttempts: { increment: 1 }, ...(left === 0 ? { checkInLockedAt: now } : {}) },
    });
    if (left === 0) throw new AppError(httpStatus.LOCKED, 'Wrong code. Check-in is locked. Contact support.');
    throw new AppError(httpStatus.BAD_REQUEST, `Wrong code. ${left} tries left.`);
  }
  await prisma.$transaction((tx) => transition(tx, l.b, 'STARTED', creatorUserId, { startedAt: now }));
}

export async function deliver(creatorUserId: string, bookingId: string, input: TDeliverInput, now = new Date()) {
  const l = await load(bookingId);
  asCreator(l, creatorUserId);
  assertTransition(l.b.status, 'DELIVERED');
  const offer = await prisma.offer.findUnique({ where: { id: l.b.offerId } });
  const files = input.files ?? [];
  if (offer?.mode !== 'TEACH' && files.length === 0) throw new AppError(httpStatus.BAD_REQUEST, 'Upload at least one file');
  await prisma.$transaction(async (tx) => {
    await transition(tx, l.b, 'DELIVERED', creatorUserId, { deliveredAt: now }, { files: files.length });
    for (const f of files) {
      await tx.delivery.create({ data: { bookingId, fileUrl: f.fileUrl, previewUrl: f.previewUrl ?? null } });
    }
  });
}

// ---------- money exits (also used by admin and jobs) ----------

/** Release to the creator: client approved, auto-release, or admin closes a dispute for the creator. */
export async function releaseBooking(bookingId: string, actorId: string | null) {
  const l = await load(bookingId);
  assertTransition(l.b.status, 'RELEASED');
  const paid = await paidOf(prisma, bookingId);
  if (paid.cardCents + paid.creditCents !== l.b.priceCents) {
    throw new Error(`Booking ${bookingId} paid ${paid.cardCents + paid.creditCents} but price is ${l.b.priceCents}`);
  }
  const s: TSettlement = { toCardCents: 0, toCreditCents: 0, platformFeeCents: l.b.platformFeeCents, toCreatorCents: l.b.creatorCents };
  await finish(l, 'RELEASED', actorId, s, {
    data: { releasedAt: new Date() },
    countComplete: true,
    ledger: [{ bookingId, kind: 'RELEASE', amountCents: l.b.priceCents, currency: l.b.currency, idempotencyKey: `${bookingId}:release` }],
  });
}

/**
 * Admin refund of a disputed booking. `refundCents` defaults to everything paid; the rest goes
 * to the creator less the normal fee. `asCredit` gives Makora credit instead of a card refund.
 */
export async function refundBooking(bookingId: string, opts: { actorId: string | null; refundCents?: number; asCredit?: boolean }) {
  const l = await load(bookingId);
  assertTransition(l.b.status, 'REFUNDED');
  const paid = await paidOf(prisma, bookingId);
  const total = paid.cardCents + paid.creditCents;
  const s = settle(paid, opts.refundCents ?? total, await feeRate(), opts.asCredit ?? false);
  await finish(l, 'REFUNDED', opts.actorId, s, { meta: { refundCents: opts.refundCents ?? total, asCredit: !!opts.asCredit } });
  return s;
}

/** Expiry job: no reply in time = full refund. */
export async function expireBooking(bookingId: string, now = new Date()) {
  const l = await load(bookingId);
  if (l.b.status !== 'REQUESTED' || l.b.expiresAt.getTime() > now.getTime()) return false;
  await fullRefund(l, 'EXPIRED', 'BEFORE_ACCEPT', null);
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
  const [users, offers] = await Promise.all([
    prisma.user.findMany({ where: { id: { in: userIds } }, select: { id: true, handle: true, displayName: true, avatarUrl: true } }),
    prisma.offer.findMany({ where: { id: { in: [...new Set(rows.map((r) => r.offerId))] } }, select: { id: true, title: true } }),
  ]);
  const userById = new Map(users.map((u) => [u.id, u]));
  const creatorById = new Map(creators.map((c) => [c.id, c]));
  const offerById = new Map(offers.map((o) => [o.id, o]));
  return rows.map((b) => {
    const c = creatorById.get(b.creatorId);
    const u = userById.get(viewer === 'client' ? (c?.userId ?? '') : b.clientId);
    return {
      offerTitle: offerById.get(b.offerId)?.title ?? null,
      counterpart: {
        displayName: (viewer === 'client' ? c?.displayName : null) ?? u?.displayName ?? null,
        handle: u?.handle ?? null,
        avatarUrl: u?.avatarUrl ?? null,
      },
    };
  });
}

export async function getBooking(userId: string, bookingId: string) {
  const l = await load(bookingId);
  const viewer = l.b.clientId === userId ? 'client' : l.creator.userId === userId ? 'creator' : null;
  if (!viewer) throw new AppError(httpStatus.FORBIDDEN, 'Not your booking');
  const deliveries = await prisma.delivery.findMany({ where: { bookingId } });
  const unlocked = viewer === 'creator' || l.b.status === 'RELEASED';
  const [extra] = await withCounterparts([l.b], viewer);
  return {
    ...viewFor(l.b, viewer),
    ...extra,
    deliveries: deliveries.map((d) => ({ ...d, fileUrl: unlocked ? d.fileUrl : null })),
  };
}

export async function listBookings(userId: string, as: 'client' | 'creator', page = 1, limit = 20) {
  let where: Prisma.BookingWhereInput;
  if (as === 'client') where = { clientId: userId };
  else {
    const creator = await prisma.creatorProfile.findUnique({ where: { userId } });
    if (!creator) return { data: [], total: 0 };
    where = { creatorId: creator.id };
  }
  const [rows, total] = await Promise.all([
    prisma.booking.findMany({ where, orderBy: { startsAt: 'desc' }, skip: (page - 1) * limit, take: limit }),
    prisma.booking.count({ where }),
  ]);
  const extras = await withCounterparts(rows, as);
  return { data: rows.map((b, i) => ({ ...viewFor(b, as), ...extras[i] })), total };
}
