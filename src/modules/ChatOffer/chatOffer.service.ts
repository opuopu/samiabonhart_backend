import { randomUUID } from 'crypto';
import httpStatus from 'http-status';
import type { ChatOffer, Prisma } from '../../../generated/prisma/client';
import AppError from '../../errors/AppError';
import { checkContact } from '../../lib/contactBlocker';
import { logger } from '../../lib/logger';
import { isPlus } from '../../lib/plus';
import { prisma } from '../../lib/prisma';
import { ruleNumber } from '../../lib/ruleNumber';
import { SEEN_BY_CREATOR } from '../Booking/booking.constant';
import { splitPrice } from '../Booking/booking.money';
import { rule } from '../Booking/booking.rules';
import { assertCreatorCanWork, closeChatOfferPayment } from '../Booking/booking.service';
import { CHAT_OPEN_STATUSES, PRE_TRIP_STATUSES } from '../Message/message.constant';
import { isBlockedEitherWay } from '../Message/message.service';
import { assertSelfLive } from '../CreatorProfile/creatorLive';
import { assertCreatorPlus, isRemote } from '../Offer/offer.remote';
import { recordViolation } from '../Strike/violation.service';
import { studioBusy } from '../Studio/studio.busy';
import { conflict, creatorBusy, notOpen, PAYING, tellChatOffer } from './chatOffer.shared';
import type { TChatRef, TSendInput } from './chatOffer.validation';

// Sending, reading and closing chat offers (ADR-0020). Accepting is in chatOffer.accept.ts.

const HOUR = 3_600_000;
const EXPIRES_IN = { H24: 24 * HOUR, D3: 72 * HOUR, D7: 168 * HOUR } as const;
const BATCH = 100;
const ONE_OPEN = 'This chat already has an open offer';

const bad = (message: string) => new AppError(httpStatus.BAD_REQUEST, message);
const forbidden = (message: string) => new AppError(httpStatus.FORBIDDEN, message);

/** What both sides see. `creatorCents` is what the creator earns after the Makora fee. */
function view(o: ChatOffer, feeRate: number, now = new Date()) {
  const { updatedAt, ...rest } = o;
  void updatedAt;
  const overdue = o.status === 'OPEN' && o.expiresAt.getTime() <= now.getTime();
  return { ...rest, status: overdue ? ('EXPIRED' as const) : o.status, creatorCents: splitPrice(o.priceCents, feeRate).creatorCents };
}
export const viewChatOffer = async (o: ChatOffer, now?: Date) => view(o, await rule('PLATFORM_FEE_RATE'), now);

/** The chat and the caller's side of it. Strangers get 403, as in the chat itself. */
async function loadChat(userId: string, ref: TChatRef) {
  const chat = ref.conversationId
    ? await prisma.conversation.findUnique({ where: { id: ref.conversationId }, select: { clientId: true, creatorId: true } })
    : await prisma.booking.findUnique({ where: { id: ref.bookingId }, select: { clientId: true, creatorId: true, status: true } });
  const creator = chat && (await prisma.creatorProfile.findUnique({ where: { id: chat.creatorId } }));
  if (!chat || !creator) throw new AppError(httpStatus.NOT_FOUND, 'Chat not found');
  const side = chat.clientId === userId ? ('client' as const) : creator.userId === userId ? ('creator' as const) : null;
  if (!side) throw forbidden('You are not part of this chat');
  // A creator does not know about a request before its payment is confirmed.
  if (side === 'creator' && ref.bookingId && !(await prisma.booking.findFirst({ where: { id: ref.bookingId, ...SEEN_BY_CREATOR } }))) {
    throw new AppError(httpStatus.NOT_FOUND, 'Chat not found');
  }
  return { clientId: chat.clientId, creator, side, status: 'status' in chat ? (chat.status as string) : null };
}

async function assertContent(userId: string, input: TSendInput) {
  const reasons = [...checkContact(input.title).reasons, ...checkContact(input.details).reasons];
  if (reasons.length > 0) {
    await recordViolation(userId, 'CHAT', reasons);
    throw bad('Keep contact details in the app');
  }
  const [min, max] = await Promise.all([ruleNumber('MIN_OFFER_PRICE_CENTS'), ruleNumber('MAX_OFFER_PRICE_CENTS')]);
  if (input.priceCents < min) throw bad(`The lowest price is $${min / 100}`);
  if (input.priceCents > max) throw bad(`The highest price is $${max / 100}`);
}

export async function sendChatOffer(userId: string, input: TSendInput, now = new Date()) {
  const ref: TChatRef = input.conversationId ? { conversationId: input.conversationId } : { bookingId: input.bookingId };
  const { clientId, creator, side, status } = await loadChat(userId, ref);
  if (side !== 'creator') throw forbidden('Only the creator can send an offer');
  assertSelfLive(creator);
  if (await isBlockedEitherWay(clientId, userId)) throw new AppError(httpStatus.NOT_FOUND, 'Chat not found');
  // Same rule as writing a message in this chat.
  if (status && !CHAT_OPEN_STATUSES.includes(status) && !(PRE_TRIP_STATUSES.includes(status) && (await isPlus(userId)))) {
    throw forbidden('This chat is closed');
  }
  await assertContent(userId, input);
  if (isRemote(input.format)) await assertCreatorPlus(userId);
  await assertCreatorCanWork(userId, creator);

  const startsAt = new Date(input.startsAt);
  const expiresAt = new Date(now.getTime() + EXPIRES_IN[input.expiresIn]);
  if (expiresAt.getTime() > startsAt.getTime() - HOUR) throw bad('The offer must end at least 1 hour before the start. Choose a shorter time or a later start');
  if (input.sourceOfferId) {
    const source = await prisma.offer.findUnique({ where: { id: input.sourceOfferId }, select: { creatorId: true, kind: true } });
    if (!source || source.creatorId !== creator.id || source.kind === 'CHAT') throw new AppError(httpStatus.NOT_FOUND, 'Offer not found');
  }
  const session = { creatorId: creator.id, startsAt, durationMin: input.durationMin };
  if (await creatorBusy(prisma, session)) throw conflict('You already have a booking at this time');
  // The client could not accept it.
  if (await studioBusy(prisma, session)) throw conflict('You already have something at this time');

  // An offer past its time must not block a new one until the job runs.
  const old = await prisma.chatOffer.findFirst({ where: { ...ref, status: 'OPEN' } });
  if (old && (old.expiresAt.getTime() > now.getTime() || !(await expireOne(old, now)))) throw conflict(ONE_OPEN);

  const id = randomUUID();
  const terms = { title: input.title, durationMin: input.durationMin, format: input.format, priceCents: input.priceCents };
  let offer: ChatOffer;
  try {
    offer = await prisma.$transaction(async (tx) => {
      // The private copy bookings point at: same id, never active, in no list.
      await tx.offer.create({ data: { id, kind: 'CHAT', creatorId: creator.id, description: input.details, active: false, ...terms } });
      return tx.chatOffer.create({
        data: { id, ...ref, creatorId: creator.id, clientId, sourceOfferId: input.sourceOfferId ?? null, details: input.details, ...terms, startsAt, expiresAt },
      });
    });
  } catch (err) {
    // Partial unique index: another offer was sent at the same moment.
    if ((err as { code?: unknown }).code === 'P2002') throw conflict(ONE_OPEN);
    throw err;
  }
  void tellChatOffer(offer, 'received', 'client', 'New offer', `${creator.displayName} sent you an offer: ${offer.title}.`);
  return viewChatOffer(offer, now);
}

export async function listChatOffers(userId: string, ref: TChatRef) {
  await loadChat(userId, ref);
  const rows = await prisma.chatOffer.findMany({ where: ref, orderBy: { createdAt: 'desc' }, take: BATCH });
  const feeRate = await rule('PLATFORM_FEE_RATE');
  return rows.map((o) => view(o, feeRate));
}

/**
 * Close an open offer, together with a payment that was started and not finished. One transaction, so it
 * wins or loses against that payment as a whole. 409 while the card is being charged or when it is closed already.
 */
async function close(o: ChatOffer, to: 'DECLINED' | 'CANCELLED' | 'EXPIRED', now: Date): Promise<ChatOffer> {
  const flip = async (tx: Prisma.TransactionClient) => {
    const done = await tx.chatOffer.updateMany({
      where: { id: o.id, status: 'OPEN', ...(to === 'EXPIRED' ? { expiresAt: { lte: now } } : {}) },
      data: { status: to },
    });
    if (done.count !== 1) throw notOpen();
  };
  const started = (db: Prisma.TransactionClient) => db.booking.findFirst({ where: { chatOfferId: o.id, status: 'REQUESTED' }, select: { id: true, acceptClaimedAt: true } });

  for (let round = 0; round < 3; round++) {
    const payment = await started(prisma);
    try {
      if (payment) await closeChatOfferPayment(payment.id, now, flip);
      else {
        await prisma.$transaction(async (tx) => {
          await flip(tx);
          if (await started(tx)) throw conflict(PAYING); // started a moment ago: undo, and close it with the offer
        });
      }
      return { ...o, status: to };
    } catch (err) {
      if (!(err instanceof AppError) || err.statusCode !== httpStatus.CONFLICT) throw err;
      const current = await prisma.chatOffer.findUnique({ where: { id: o.id } });
      if (current?.status !== 'OPEN') throw notOpen();
      if ((await started(prisma))?.acceptClaimedAt) throw conflict(PAYING);
    }
  }
  throw conflict(PAYING);
}

async function loadOffer(id: string) {
  const o = await prisma.chatOffer.findUnique({ where: { id } });
  if (!o) throw new AppError(httpStatus.NOT_FOUND, 'Offer not found');
  return o;
}

/** Past its time but not closed by the job yet: nobody can answer it any more. */
const assertOpen = (o: ChatOffer, now: Date) => {
  if (o.status !== 'OPEN' || o.expiresAt.getTime() <= now.getTime()) throw notOpen();
};

export async function declineChatOffer(userId: string, id: string, now = new Date()) {
  const o = await loadOffer(id);
  if (o.clientId !== userId) throw forbidden('This offer is not for you');
  assertOpen(o, now);
  const done = await close(o, 'DECLINED', now);
  void tellChatOffer(done, 'declined', 'creator', 'Offer declined', `Your offer "${o.title}" was declined.`);
  return viewChatOffer(done, now);
}

export async function cancelChatOffer(userId: string, id: string, now = new Date()) {
  const o = await loadOffer(id);
  const creator = await prisma.creatorProfile.findUnique({ where: { id: o.creatorId }, select: { userId: true } });
  if (creator?.userId !== userId) throw forbidden('This is not your offer');
  assertOpen(o, now);
  return viewChatOffer(await close(o, 'CANCELLED', now), now);
}

async function expireOne(o: ChatOffer, now: Date): Promise<boolean> {
  try {
    const done = await close(o, 'EXPIRED', now);
    void tellChatOffer(done, 'expired', 'client', 'Offer ended', `The offer "${o.title}" has ended.`);
    void tellChatOffer(done, 'expired', 'creator', 'Offer ended', `Your offer "${o.title}" ended without an answer.`);
    return true;
  } catch (err) {
    logger.warn({ err, chatOfferId: o.id }, 'chat offer expiry skipped');
    return false;
  }
}

/** Minute job. Safe to run twice: each offer is closed once. */
export async function expireChatOffers(now = new Date()): Promise<number> {
  const due = await prisma.chatOffer.findMany({ where: { status: 'OPEN', expiresAt: { lte: now } }, take: BATCH });
  let done = 0;
  for (const o of due) if (await expireOne(o, now)) done++;
  return done;
}
