import httpStatus from 'http-status';
import type { Offer, Prisma } from '../../../generated/prisma/client';
import AppError from '../../errors/AppError';
import { getBusinessRule } from '../../lib/businessRules';
import { contactBlocked, firstBlockedField } from '../../lib/contactBlocker';
import { prisma } from '../../lib/prisma';
import { ruleNumber } from '../../lib/ruleNumber';
import { hiddenByBlock } from '../Block/block.hides';
import { isLive } from '../CreatorProfile/creatorLive';
import { getOwnCreator } from '../CreatorProfile/creatorProfile.service';
import { recordViolation } from '../Strike/violation.service';
import { goalsOf, TGoalOffer } from './offer.goals';
import { assertCreatorPlus, isRemote } from './offer.remote';
import { customUpdate, standardUpdate, TCustomOffer, TStandardOffer } from './offer.validation';
import { LISTED_OFFER, offersFor, ownOffers } from './offer.view';

const bad = (message: string) => new AppError(httpStatus.BAD_REQUEST, message);
const notFound = () => new AppError(httpStatus.NOT_FOUND, 'Offer not found');

const blockContact = async (userId: string, fields: Record<string, string | undefined>, message: string) => {
  const field = firstBlockedField(fields);
  if (!field) return;
  await recordViolation(userId, 'BIO', `offer ${field}`);
  throw bad(message);
};

const checkStandard = async (userId: string, input: Partial<TStandardOffer>) => {
  await blockContact(userId, { title: input.title }, contactBlocked('in an offer'));
  if (input.priceCents !== undefined) {
    const min = await getBusinessRule<number>('MIN_OFFER_PRICE_CENTS');
    if (input.priceCents < min) throw bad(`Minimum price is ${min} cents`);
  }
};

/** Text and price rules of custom offers (ADR-0020). */
const checkCustom = async (userId: string, input: Partial<TCustomOffer>) => {
  await blockContact(userId, { title: input.title, description: input.description }, 'Keep contact details in the app');
  if (input.priceCents !== undefined) {
    const [min, max] = await Promise.all([ruleNumber('MIN_OFFER_PRICE_CENTS'), ruleNumber('MAX_OFFER_PRICE_CENTS')]);
    if (input.priceCents < min) throw bad(`The lowest price is $${min / 100}`);
    if (input.priceCents > max) throw bad(`The highest price is $${max / 100}`);
  }
};

/** Locks the creator row, so two offers switched on at the same moment are counted one after the other. */
const lockCreator = (tx: Prisma.TransactionClient, creatorId: string) =>
  tx.$queryRaw`SELECT 1 AS "ok" FROM "creator_profiles" WHERE "id" = ${creatorId} FOR UPDATE`;

const assertRoomForCustom = async (tx: Prisma.TransactionClient, creatorId: string) => {
  const max = await ruleNumber('CUSTOM_OFFERS_MAX_ACTIVE');
  const on = await tx.offer.count({ where: { creatorId, kind: 'CUSTOM', active: true } });
  if (on >= max) throw new AppError(httpStatus.CONFLICT, `You can have up to ${max} active offers. Switch one off first`);
};

/** Load an offer and make sure the caller owns it. Private chat copies cannot be changed here. */
const getOwned = async (userId: string, offerId: string) => {
  const creator = await getOwnCreator(userId);
  const offer = await prisma.offer.findUnique({ where: { id: offerId } });
  if (!offer) throw notFound();
  if (offer.creatorId !== creator.id) throw new AppError(httpStatus.FORBIDDEN, 'This is not your offer');
  if (offer.kind === 'CHAT') throw notFound();
  return offer;
};

const ownView = async (userId: string, offer: Offer) => (await ownOffers(userId, [offer]))[0];

const create = async (userId: string, input: TStandardOffer | TCustomOffer) => {
  const creator = await getOwnCreator(userId);
  if (input.kind !== 'CUSTOM') {
    await checkStandard(userId, input);
    return ownView(userId, await prisma.offer.create({ data: { ...input, creatorId: creator.id } }));
  }
  await checkCustom(userId, input);
  if (isRemote(input.format)) await assertCreatorPlus(userId);
  const offer = await prisma.$transaction(async (tx) => {
    if (input.active !== false) {
      await lockCreator(tx, creator.id);
      await assertRoomForCustom(tx, creator.id);
    }
    return tx.offer.create({ data: { ...input, creatorId: creator.id } });
  });
  return ownView(userId, offer);
};

const updateCustom = async (userId: string, offer: Offer, data: Partial<Omit<TCustomOffer, 'kind'>>) => {
  await checkCustom(userId, data);
  // Switching off is always allowed; any other change of a remote offer needs Plus.
  const onlySwitchOff = data.active === false && Object.keys(data).length === 1;
  if (!onlySwitchOff && (isRemote(offer.format) || isRemote(data.format))) await assertCreatorPlus(userId);
  if (data.active !== true) return prisma.offer.update({ where: { id: offer.id }, data });
  return prisma.$transaction(async (tx) => {
    await lockCreator(tx, offer.creatorId);
    // Read again under the lock: only an offer that is off now takes a new place.
    const current = await tx.offer.findUnique({ where: { id: offer.id }, select: { active: true } });
    if (!current) throw notFound();
    if (!current.active) await assertRoomForCustom(tx, offer.creatorId);
    return tx.offer.update({ where: { id: offer.id }, data });
  });
};

const update = async (userId: string, offerId: string, input: Record<string, unknown>) => {
  const offer = await getOwned(userId, offerId);
  const isCustom = offer.kind === 'CUSTOM';
  if (input.kind !== undefined && input.kind !== (isCustom ? 'CUSTOM' : 'STANDARD')) throw bad('The kind of an offer cannot change');
  if (isCustom) {
    const { kind: _kind, ...data } = customUpdate.parse(input);
    void _kind;
    return ownView(userId, await updateCustom(userId, offer, data));
  }
  const { kind: _kind, ...data } = standardUpdate.parse(input);
  void _kind;
  await checkStandard(userId, data);
  return ownView(userId, await prisma.offer.update({ where: { id: offerId }, data }));
};

/** Offers with bookings are kept (history) and just switched off. */
const remove = async (userId: string, offerId: string) => {
  await getOwned(userId, offerId);
  const used = await prisma.booking.count({ where: { offerId } });
  if (used > 0) {
    await prisma.offer.update({ where: { id: offerId }, data: { active: false } });
    return { removed: false, deactivated: true };
  }
  await prisma.offer.delete({ where: { id: offerId } });
  return { removed: true, deactivated: false };
};

const listMine = async (userId: string) => {
  const creator = await getOwnCreator(userId);
  const offers = await prisma.offer.findMany({ where: { creatorId: creator.id, kind: { not: 'CHAT' } }, orderBy: { createdAt: 'desc' } });
  return ownOffers(userId, offers);
};

/** The goals clients find this offer under while the creator chose none. The form shows them as already picked. */
const goalHints = async (userId: string, offer: TGoalOffer) => {
  const creator = await prisma.creatorProfile.findUnique({
    where: { userId },
    select: { skills: true, genres: { where: { genre: { active: true } }, select: { genre: { select: { name: true, synonyms: true } } } } },
  });
  if (!creator) throw new AppError(httpStatus.NOT_FOUND, 'Creator profile not found');
  return { goals: goalsOf({ title: offer.title, description: offer.description, format: offer.format }, { skills: creator.skills, genres: creator.genres.map((g) => g.genre) }) };
};

const listForCreator = async (viewerId: string, creatorId: string) => {
  const creator = await prisma.creatorProfile.findUnique({ where: { id: creatorId }, select: { userId: true, status: true, idStatus: true, payoutReady: true, marketOpen: true } });
  if (!creator || (await hiddenByBlock(viewerId, creator.userId))) throw new AppError(httpStatus.NOT_FOUND, 'Creator not found');
  if (creator.userId !== viewerId && !isLive(creator)) return [];
  const offers = await prisma.offer.findMany({ where: { creatorId, ...LISTED_OFFER }, orderBy: { priceCents: 'asc' } });
  return offersFor(viewerId, creator.userId, offers);
};

export const OfferService = { create, update, remove, listMine, listForCreator, goalHints };
