import { prisma } from '../lib/prisma';
import { finishPaidChatOffer } from '../modules/ChatOffer/chatOffer.accept';
import { expireChatOffers } from '../modules/ChatOffer/chatOffer.service';

// ADR-0020. Both are safe to run twice: the booking claim and the offer status decide.

const BATCH = 100;

/** Chat offers that were paid, but the step after the webhook did not finish. */
export async function runChatOfferCompletion(now = new Date()): Promise<number> {
  const paid = await prisma.booking.findMany({
    where: {
      chatOfferId: { not: null },
      status: 'REQUESTED',
      acceptClaimedAt: null,
      OR: [{ paymentIntentId: null }, { ledger: { some: { kind: 'HOLD' } } }],
    },
    select: { id: true },
    take: BATCH,
  });
  let done = 0;
  for (const { id } of paid) if (await finishPaidChatOffer(id, now)) done++;
  return done;
}

/** Open offers past their time. */
export const runChatOfferExpiry = (now = new Date()) => expireChatOffers(now);
