import type { Goal, Mode } from '../../../generated/prisma/client';
import httpStatus from 'http-status';
import AppError from '../../errors/AppError';
import { getBusinessRule } from '../../lib/businessRules';
import { CONTACT_BLOCKED_MESSAGE, checkContact } from '../../lib/contactBlocker';
import { prisma } from '../../lib/prisma';
import { getOwnCreator } from '../CreatorProfile/creatorProfile.service';
import { recordViolation } from '../Strike/violation.service';

type TOffer = {
  title: string;
  mode: Mode;
  goals?: Goal[];
  durationMin: number;
  priceCents: number;
  active?: boolean;
};

const checkInput = async (input: Partial<TOffer>, userId?: string) => {
  if (input.title && checkContact(input.title).blocked) {
    if (userId) await recordViolation(userId, 'BIO', 'offer title');
    throw new AppError(httpStatus.BAD_REQUEST, CONTACT_BLOCKED_MESSAGE);
  }
  if (input.priceCents !== undefined) {
    const min = await getBusinessRule<number>('MIN_OFFER_PRICE_CENTS');
    if (input.priceCents < min) throw new AppError(httpStatus.BAD_REQUEST, `Minimum price is ${min} cents`);
  }
};

/** Load an offer and make sure the caller owns it. */
const getOwned = async (userId: string, offerId: string) => {
  const creator = await getOwnCreator(userId);
  const offer = await prisma.offer.findUnique({ where: { id: offerId } });
  if (!offer) throw new AppError(httpStatus.NOT_FOUND, 'Offer not found');
  if (offer.creatorId !== creator.id) throw new AppError(httpStatus.FORBIDDEN, 'This is not your offer');
  return offer;
};

const create = async (userId: string, input: TOffer) => {
  const creator = await getOwnCreator(userId);
  await checkInput(input, userId);
  return prisma.offer.create({ data: { ...input, creatorId: creator.id } });
};

const update = async (userId: string, offerId: string, input: Partial<TOffer>) => {
  await getOwned(userId, offerId);
  await checkInput(input, userId);
  return prisma.offer.update({ where: { id: offerId }, data: input });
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
  return prisma.offer.findMany({ where: { creatorId: creator.id }, orderBy: { createdAt: 'desc' } });
};

const listForCreator = (creatorId: string) =>
  prisma.offer.findMany({ where: { creatorId, active: true }, orderBy: { priceCents: 'asc' } });

export const OfferService = { create, update, remove, listMine, listForCreator };
