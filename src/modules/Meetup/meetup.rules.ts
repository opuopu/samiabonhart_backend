import httpStatus from 'http-status';
import type { Prisma } from '../../../generated/prisma/client';
import AppError from '../../errors/AppError';
import { getBusinessRule } from '../../lib/businessRules';
import { checkContact } from '../../lib/contactBlocker';
import { prisma } from '../../lib/prisma';
import { MIN_SEAT_PRICE_CENTS } from '../SeatPayment/seatPayment.rules';
import { TAKEN_STATUSES } from '../SeatPayment/seatPayment.store';

// Checks shared by creating and editing a meetup.

export type MeetupTx = Prisma.TransactionClient;

/** Words that mean the host is selling something. A paid meetup sets priceCents; the text may not sell. */
const SELLING_RE = /\b(\$\s?\d|\d+\s?(usd|dollars?|bucks)|price|tickets?|buy|sale|discount|promo|pay\b|paid|fee\b|book\s+now)/i;

export function assertMeetupText(m: { title: string; description?: string | null; placeText: string }) {
  const text = `${m.title} ${m.description ?? ''} ${m.placeText}`;
  if (SELLING_RE.test(text)) throw new AppError(httpStatus.BAD_REQUEST, 'Meetups cannot be used to sell. Remove prices and offers.');
  if (checkContact(text).blocked) throw new AppError(httpStatus.BAD_REQUEST, 'Remove contact details and links from your meetup.');
}

export async function assertMeetupCapacity(capacity: number) {
  const [min, max] = await Promise.all([
    getBusinessRule<number>('MEETUP_CAPACITY_MIN'),
    getBusinessRule<number>('MEETUP_CAPACITY_MAX'),
  ]);
  if (capacity < min || capacity > max) throw new AppError(httpStatus.BAD_REQUEST, `Capacity must be between ${min} and ${max}.`);
}

export async function assertMeetupPrice(hostId: string, priceCents: number) {
  if (priceCents <= 0) return;
  if (!Number.isInteger(priceCents) || priceCents < MIN_SEAT_PRICE_CENTS) {
    throw new AppError(httpStatus.BAD_REQUEST, `A paid meetup costs at least ${MIN_SEAT_PRICE_CENTS} cents.`);
  }
  // The host is paid through the creator payout account.
  if (!(await prisma.creatorProfile.findUnique({ where: { userId: hostId }, select: { id: true } }))) {
    throw new AppError(httpStatus.FORBIDDEN, 'Set up your creator profile before hosting a paid meetup.');
  }
}

export const takenSeats = (tx: MeetupTx, meetupId: string) =>
  tx.meetupRsvp.count({ where: { meetupId, paymentStatus: { in: TAKEN_STATUSES } } });

/** Joining and editing wait for each other, so a seat is never taken on details that just changed. */
export const lockMeetup = (tx: MeetupTx, meetupId: string) => tx.$executeRaw`SELECT 1 FROM "meetups" WHERE "id" = ${meetupId} FOR UPDATE`;
