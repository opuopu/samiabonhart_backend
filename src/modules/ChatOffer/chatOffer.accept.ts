import httpStatus from 'http-status';
import type { Booking, ChatOffer, Prisma } from '../../../generated/prisma/client';
import AppError from '../../errors/AppError';
import { checkContact } from '../../lib/contactBlocker';
import { logger } from '../../lib/logger';
import { prisma } from '../../lib/prisma';
import { tell } from '../../lib/tell';
import { UpgradeRequiredError } from '../../lib/upgrade';
import {
  assertCreatorCanWork, cardPartOf, closeChatOfferPayment, completeChatOfferPayment, pendingHoldIds, placeRequest,
  recoverClaim, TCreatorRow, viewFor,
} from '../Booking/booking.service';
import { assertBookable } from '../CreatorProfile/creatorLive';
import { isBlockedEitherWay } from '../Message/message.service';
import { CREATOR_NOT_FREE, studioBusy, studioBusyLocked } from '../Studio/studio.busy';
import { assertRemoteBookable, isRemote, OFFER_UNAVAILABLE } from '../Offer/offer.remote';
import { checkBookingPayment } from '../Payment/payment.confirm';
import { NO_SHEET_CUSTOMER, sheetCustomerForIntent } from '../Payment/payment.customer';
import { getPaymentProvider } from '../Payment/payment.provider';
import { recordViolation } from '../Strike/violation.service';
import { conflict, creatorBusy, notOpen, PAYING, tellChatOffer } from './chatOffer.shared';
import type { TAcceptInput } from './chatOffer.validation';

// Accepting a chat offer (ADR-0020). The client's payment is a REQUESTED booking with `chatOfferId`, hidden
// from everyone. When Stripe confirms the card hold, the usual claim and capture turn it into an ACCEPTED
// booking and the offer into ACCEPTED in one transaction. The claim locks the offer, so paying, cancelling,
// declining and expiry have one winner. A second tap or device gets the same payment, never a new one.

type Tx = Prisma.TransactionClient;

/** How long a started payment waits for the card. The offer itself stays open after it. */
const PAY_WINDOW_MS = 30 * 60_000;

/** Another tap made the payment first. */
class PaymentExists extends AppError {
  constructor() {
    super(httpStatus.CONFLICT, PAYING);
  }
}

const isRefusal = (err: unknown) => err instanceof UpgradeRequiredError || (err instanceof AppError && err.statusCode < 500);

const openPayment = (db: Tx, chatOfferId: string) => db.booking.findFirst({ where: { chatOfferId, status: 'REQUESTED' } });

const loadCreator = async (o: ChatOffer) => {
  const creator = await prisma.creatorProfile.findUnique({ where: { id: o.creatorId } });
  if (!creator) throw conflict(OFFER_UNAVAILABLE);
  return creator;
};

/** Everything that can change after the offer was sent. Checked before paying and again before the charge. */
async function assertCanHappen(o: ChatOffer, creator: TCreatorRow) {
  if (creator.status !== 'APPROVED') throw conflict(OFFER_UNAVAILABLE);
  if (await isBlockedEitherWay(o.clientId, creator.userId)) throw new AppError(httpStatus.FORBIDDEN, 'You cannot book this user');
  await assertCreatorCanWork(creator.userId, creator).catch((err) => {
    throw err instanceof AppError ? conflict(OFFER_UNAVAILABLE) : err; // the reason is the creator's business
  });
  if (isRemote(o.format)) await assertRemoteBookable(o.clientId, creator.userId);
}

/** Inside the claim: the offer is still open, and the creator (locked) is free. */
const checkUnderLock = (o: ChatOffer, bookingId: string) => async (tx: Tx, claimedAt: Date) => {
  const open = await tx.chatOffer.updateMany({ where: { id: o.id, status: 'OPEN', expiresAt: { gt: claimedAt } }, data: { updatedAt: new Date() } });
  if (open.count !== 1) throw notOpen();
  const studio = await studioBusyLocked(tx, o);
  await tx.$queryRaw`SELECT 1 AS "ok" FROM "creator_profiles" WHERE "id" = ${o.creatorId} FOR UPDATE`;
  if (studio || (await creatorBusy(tx, o, bookingId))) throw conflict(CREATOR_NOT_FREE);
};

/** Paid: make the booking. When that is refused for good, the payment is closed and the money let go. */
async function complete(o: ChatOffer, bookingId: string, now: Date) {
  try {
    await assertCanHappen(o, await loadCreator(o));
    await completeChatOfferPayment(bookingId, checkUnderLock(o, bookingId), now);
  } catch (err) {
    // Not refused but unknown (timeout, database): the claim or the minute job settles it.
    if (!isRefusal(err)) throw err;
    // Does nothing when another call holds the claim or already finished.
    await closeChatOfferPayment(bookingId, now).catch((e) => logger.info({ err: e, bookingId }, 'chat offer payment not closed here'));
    throw err;
  }
}

/** Webhook and minute job: the card hold is confirmed. Never throws; the job tries again. */
export async function finishPaidChatOffer(bookingId: string, now = new Date()): Promise<boolean> {
  try {
    const b = await prisma.booking.findUnique({ where: { id: bookingId } });
    const o = b?.chatOfferId ? await prisma.chatOffer.findUnique({ where: { id: b.chatOfferId } }) : null;
    if (!b || !o) return false;
    try {
      await complete(o, bookingId, now);
    } catch (err) {
      logger.warn({ err, bookingId }, 'paid chat offer not booked');
      const after = await prisma.booking.findUnique({ where: { id: bookingId } });
      if (after?.status === 'EXPIRED') {
        tell(b.clientId, 'payment.chat_offer_not_booked', { chatOfferId: o.id }, 'Your booking was not made',
          'We could not book this offer, so the payment was released. You were not charged.');
      }
      return false;
    }
    return true;
  } catch (err) {
    logger.error({ err, bookingId }, 'chat offer payment check failed, will retry');
    return false;
  }
}

/** After the booking is saved: tell the creator. Never throws. */
export async function tellChatOfferAccepted(chatOfferId: string) {
  const o = await prisma.chatOffer.findUnique({ where: { id: chatOfferId } }).catch(() => null);
  if (o) await tellChatOffer(o, 'accepted', 'creator', 'Offer accepted', `Your offer "${o.title}" was accepted and paid. It is in your bookings.`);
}

/** Same shape as POST /bookings. */
async function bodyOf(b: Booking, sheet: { clientSecret: string | null; customerId: string | null; customerEphemeralKeySecret: string | null }) {
  const cardCents = await cardPartOf(b);
  return {
    booking: { ...(await viewFor(b, 'client')), paymentPending: !b.acceptedAt && cardCents > 0, cardCents },
    ...sheet,
    cardCents,
    creditCents: b.priceCents - b.referralDiscountCents - cardCents,
    referralDiscountCents: b.referralDiscountCents,
  };
}

/** A payment was started before: hand it back, or settle it. Null means look again. */
async function resume(o: ChatOffer, b: Booking, now: Date) {
  if (b.acceptClaimedAt) {
    if ((await recoverClaim(b.id, now)) === 'BUSY') throw conflict(PAYING);
    return null;
  }
  if (b.expiresAt.getTime() <= now.getTime()) {
    await closeChatOfferPayment(b.id, now);
    return null;
  }
  if (!b.paymentIntentId || (await pendingHoldIds([b])).size === 0) {
    await complete(o, b.id, now);
    return null;
  }
  const provider = getPaymentProvider();
  const pi = await provider.getClientSecret(b.paymentIntentId);
  if (pi.status === 'requires_capture') {
    // Card held, the webhook is late. The same step as the webhook; whichever comes second does nothing.
    await checkBookingPayment(b, now);
    return null;
  }
  if (pi.status === 'canceled') {
    await closeChatOfferPayment(b.id, now);
    return null;
  }
  if (pi.status === 'succeeded') throw conflict(PAYING);
  if (!pi.clientSecret) throw new AppError(httpStatus.SERVICE_UNAVAILABLE, 'Card payments are not available right now');
  return bodyOf(b, { clientSecret: pi.clientSecret, ...(await sheetCustomerForIntent(provider, o.clientId, pi.customerId)) });
}

async function start(o: ChatOffer, input: TAcceptInput, now: Date) {
  const creator = await loadCreator(o);
  if ((await creatorBusy(prisma, o)) || (await studioBusy(prisma, o))) throw conflict(CREATOR_NOT_FREE);
  const remote = isRemote(o.format);
  const { row, body } = await placeRequest(o.clientId, {
    creator,
    // The private CHAT copy made when the offer was sent has the same id.
    offer: { id: o.id, title: o.title, durationMin: o.durationMin, format: o.format, priceCents: o.priceCents, currency: 'usd' },
    now,
    useCredit: input.useCredit,
    booking: {
      kind: 'SCHEDULED',
      chatOfferId: o.id,
      startsAt: o.startsAt,
      expiresAt: new Date(Math.min(now.getTime() + PAY_WINDOW_MS, o.expiresAt.getTime())),
      whereKind: remote ? 'VIDEO_CALL' : (input.whereKind ?? 'CREATOR_SPOT'),
      placeText: remote ? null : (input.placeText ?? null),
      brief: o.details,
    },
    prepare: async (tx) => {
      // Locks the offer: a second tap, a cancel or the expiry job waits here and then sees this payment.
      const open = await tx.chatOffer.updateMany({ where: { id: o.id, status: 'OPEN', expiresAt: { gt: now } }, data: { updatedAt: new Date() } });
      if (open.count !== 1) throw notOpen();
      if (await openPayment(tx, o.id)) throw new PaymentExists();
      return null;
    },
  });
  // Paid fully with credit: booked at once.
  if (body.cardCents > 0) return body;
  await complete(o, row.id, now);
  return null;
}

export async function acceptChatOffer(userId: string, id: string, input: TAcceptInput, now = new Date()) {
  if (checkContact(input.placeText).blocked) {
    await recordViolation(userId, 'NOTE', checkContact(input.placeText).reasons);
    throw new AppError(httpStatus.BAD_REQUEST, 'Keep contact details in the app');
  }
  // Each round ends in an answer, or in a settled payment that the next round reads.
  for (let round = 0; round < 4; round++) {
    const o = await prisma.chatOffer.findUnique({ where: { id } });
    if (!o) throw new AppError(httpStatus.NOT_FOUND, 'Offer not found');
    if (o.clientId !== userId) throw new AppError(httpStatus.FORBIDDEN, 'This offer is not for you');
    if (o.status === 'ACCEPTED' && o.acceptedBookingId) {
      const b = await prisma.booking.findUnique({ where: { id: o.acceptedBookingId } });
      if (b) return bodyOf(b, { clientSecret: null, ...NO_SHEET_CUSTOMER });
    }
    if (o.status !== 'OPEN') throw notOpen();
    const payment = await openPayment(prisma, o.id);
    if (!payment?.acceptClaimedAt) {
      if (o.expiresAt.getTime() <= now.getTime()) throw notOpen();
      const creator = await loadCreator(o);
      // A new booking needs a live creator. A payment that was started before may finish (ADR-0025).
      if (!payment) assertBookable(creator, OFFER_UNAVAILABLE);
      await assertCanHappen(o, creator);
    }
    try {
      const body = payment ? await resume(o, payment, now) : await start(o, input, now);
      if (body) return body;
    } catch (err) {
      if (err instanceof PaymentExists) continue;
      // The webhook may have finished it while this call was trying.
      const current = await prisma.chatOffer.findUnique({ where: { id } });
      if (current?.status !== 'ACCEPTED') throw err;
    }
  }
  throw conflict(PAYING);
}
