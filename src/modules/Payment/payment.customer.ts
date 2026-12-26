import httpStatus from 'http-status';
import AppError from '../../errors/AppError';
import { logger } from '../../lib/logger';
import { prisma } from '../../lib/prisma';
import { getPaymentProvider, isPaymentConfigured, PaymentProvider, SavedCard } from './payment.provider';

// T-060 saved cards. Each client gets one Stripe customer, made the first time they pay by card.
// The payment sheet gets the customer and a short-lived key, so it can show saved cards and
// offer a "save this card" box. Saving is the client's choice; the server never forces it.

/** Sent next to every client secret. Null when no customer goes with the payment. */
export type TSheetCustomer = { customerId: string | null; customerEphemeralKeySecret: string | null };

export const NO_SHEET_CUSTOMER: TSheetCustomer = { customerId: null, customerEphemeralKeySecret: null };

const PM_ID = /^(pm|card|src)_[A-Za-z0-9]{1,255}$/;
const cardNotFound = () => new AppError(httpStatus.NOT_FOUND, 'Card not found');

/** The user's Stripe customer id, made and stored once. Two requests at once end on the same id. */
export async function getOrCreateCustomer(provider: PaymentProvider, userId: string): Promise<string> {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { stripeCustomerId: true, deletedAt: true } });
  if (!user || user.deletedAt) throw new AppError(httpStatus.NOT_FOUND, 'User not found');
  if (user.stripeCustomerId) return user.stripeCustomerId;
  // Stripe's idempotency key (cus:<userId>) gives the same customer to a parallel request.
  const { id } = await provider.createCustomer({ userId });
  const set = await prisma.user.updateMany({ where: { id: userId, stripeCustomerId: null }, data: { stripeCustomerId: id } });
  if (set.count === 1) return id;
  const again = await prisma.user.findUnique({ where: { id: userId }, select: { stripeCustomerId: true } });
  return again?.stripeCustomerId ?? id;
}

/** Customer id and a fresh ephemeral key for the payment sheet. */
export async function sheetCustomer(provider: PaymentProvider, customerId: string): Promise<TSheetCustomer> {
  const key = await provider.createEphemeralKey(customerId);
  return { customerId, customerEphemeralKeySecret: key.secret };
}

/**
 * For a payment sheet opened again on an existing intent: only when the intent carries this
 * user's customer (intents made before saved cards have none, and a saved card would not work).
 */
export async function sheetCustomerForIntent(provider: PaymentProvider, userId: string, intentCustomerId: string | null | undefined) {
  if (!intentCustomerId) return NO_SHEET_CUSTOMER;
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { stripeCustomerId: true } });
  if (user?.stripeCustomerId !== intentCustomerId) return NO_SHEET_CUSTOMER;
  return sheetCustomer(provider, intentCustomerId);
}

async function storedCustomer(userId: string) {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { stripeCustomerId: true } });
  return user?.stripeCustomerId ?? null;
}

/** GET /payments/methods: the signed-in user's saved cards, safe fields only. */
export async function listSavedCards(userId: string): Promise<SavedCard[]> {
  const customerId = await storedCustomer(userId);
  if (!customerId) return [];
  if (!isPaymentConfigured()) throw new AppError(httpStatus.SERVICE_UNAVAILABLE, 'Card payments are not available right now');
  const cards = await getPaymentProvider().listCards(customerId);
  return cards.map(({ id, brand, last4, expMonth, expYear }) => ({ id, brand, last4, expMonth, expYear }));
}

/** Card brand and last 4 change rarely; a short cache keeps Review and pay and You from calling Stripe on every view. */
const DEFAULT_CARD_TTL_MS = 60_000;
const defaultCardCache = new Map<string, { at: number; card: SavedCard | null }>();
export const clearDefaultCardCache = (userId?: string) => (userId ? defaultCardCache.delete(userId) : defaultCardCache.clear());

/**
 * GET /payments/methods/default: the signed-in user's default card (Stripe's default, else the newest),
 * safe fields only. Null when the user has no customer or no card. Read-only: nothing is changed in Stripe.
 */
export async function getDefaultCard(userId: string, now = Date.now()): Promise<SavedCard | null> {
  const hit = defaultCardCache.get(userId);
  if (hit && now - hit.at < DEFAULT_CARD_TTL_MS) return hit.card;
  const customerId = await storedCustomer(userId);
  if (!customerId) return null;
  if (!isPaymentConfigured()) throw new AppError(httpStatus.SERVICE_UNAVAILABLE, 'Card payments are not available right now');
  const provider = getPaymentProvider();
  const [cards, defaultId] = await Promise.all([provider.listCards(customerId), provider.defaultCardId?.(customerId) ?? null]);
  const pick = cards.find((c) => c.id === defaultId) ?? cards[0];
  const card = pick ? { id: pick.id, brand: pick.brand, last4: pick.last4, expMonth: pick.expMonth, expYear: pick.expYear } : null;
  defaultCardCache.set(userId, { at: now, card });
  return card;
}

/** DELETE /payments/methods/:id. 404 unless the card belongs to this user's customer. */
export async function removeSavedCard(userId: string, paymentMethodId: string) {
  // Stripe ids only (pm_...); anything else is never sent on to Stripe.
  if (!PM_ID.test(paymentMethodId)) throw cardNotFound();
  const customerId = await storedCustomer(userId);
  if (!customerId) throw cardNotFound();
  if (!isPaymentConfigured()) throw new AppError(httpStatus.SERVICE_UNAVAILABLE, 'Card payments are not available right now');
  const removed = await getPaymentProvider().detachCard(customerId, paymentMethodId);
  if (!removed) throw cardNotFound();
  clearDefaultCardCache(userId);
  return { removed: true };
}

/** Account delete: remove the Stripe customer and its cards. Best effort; failures are only logged. */
export async function deleteStripeCustomer(userId: string, customerId: string | null | undefined) {
  if (!customerId || !isPaymentConfigured()) return;
  try {
    await getPaymentProvider().deleteCustomer(customerId);
  } catch (err) {
    logger.warn({ err, userId }, 'account delete: removing the Stripe customer failed');
  }
}
