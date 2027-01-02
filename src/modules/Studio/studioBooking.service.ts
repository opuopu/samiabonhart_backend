import httpStatus from 'http-status';
import type { Prisma, StudioBookingRequest, StudioRequestStatus } from '../../../generated/prisma/client';
import config from '../../config';
import { codedError } from '../../errors/AppError';
import { logger } from '../../lib/logger';
import type { Page } from '../../lib/pagination';
import { prisma } from '../../lib/prisma';
import { isMakoraClient, lockCreator, makoraClientError, notFound, studioSettings } from './studio.rules';
import { isTimeZone } from './studio.time';
import { mailRequest } from './studioBooking.notice';
import { busyTimes, OPEN_REQUEST } from './studioBooking.times';
import { MIN_CARD_CENTS, percentOf } from './studioInvoice.money';
import { cardAccount, COUNTED, isOverpaid, LANDED, refundClosedDeposit, withTarget } from './studioPayment.service';

const conflict = (message: string, code: string) => codedError(httpStatus.CONFLICT, message, code);
const MINUTE = 60_000;

/** The deposit of a service, or null when it cannot be paid by card now. */
export function serviceDeposit(s: { priceCents: number; depositPct: number }, account: string | null): number | null {
  const cents = percentOf(s.priceCents, s.depositPct);
  if (cents === 0) return 0;
  return account && cents >= MIN_CARD_CENTS ? cents : null;
}

const PAYOUT = { status: true, payoutReady: true, payoutAccountRef: true, user: { select: { handle: true, deletedAt: true, suspendedAt: true } } } satisfies Prisma.CreatorProfileSelect;

export async function bookingLink(creatorId: string) {
  const [settings, c] = await Promise.all([studioSettings(creatorId), prisma.creatorProfile.findUniqueOrThrow({ where: { id: creatorId }, select: PAYOUT })]);
  return { on: settings.bookingLinkOn, url: `${config.site_url}/book/${c.user.handle}`, handle: c.user.handle };
}

export async function setBookingLink(creatorId: string, on: boolean) {
  const c = await prisma.creatorProfile.findUniqueOrThrow({ where: { id: creatorId }, select: { ...PAYOUT, availability: true } });
  if (on) {
    const services = await prisma.studioService.findMany({ where: { creatorId, active: true }, select: { priceCents: true, depositPct: true } });
    if (!services.length) throw conflict('Add a service first, so people can book something.', 'STUDIO_NO_SERVICE');
    if (services.every((s) => serviceDeposit(s, cardAccount(c)) === null)) {
      throw conflict('Finish your payout setup to take deposits, or offer a service without one.', 'STUDIO_PAYOUT_NOT_READY');
    }
  }
  // Settings are saved for the first time: start with the zone of the weekly hours.
  const zone = (c.availability as { timezone?: unknown } | null)?.timezone;
  await prisma.studioProfile.upsert({
    where: { creatorId },
    update: { bookingLinkOn: on },
    create: { creatorId, bookingLinkOn: on, ...(typeof zone === 'string' && isTimeZone(zone) ? { timeZone: zone } : {}) },
  });
  return bookingLink(creatorId);
}

const WITH_PAYMENTS = { payments: true } satisfies Prisma.StudioBookingRequestInclude;
export type TRequest = Prisma.StudioBookingRequestGetPayload<{ include: typeof WITH_PAYMENTS }>;

export const depositPaid = (r: Pick<TRequest, 'payments'>) => r.payments.some((p) => (LANDED as readonly string[]).includes(p.status) && !isOverpaid(p));
/** A request whose time to answer or pay is over has ended, also in the minute before the job says so. */
export const statusNow = (r: Pick<StudioBookingRequest, 'status' | 'expiresAt'>, now = new Date()): StudioRequestStatus =>
  (OPEN_REQUEST as readonly string[]).includes(r.status) && r.expiresAt <= now ? 'EXPIRED' : r.status;

const toRow = (r: TRequest) => ({
  id: r.id, serviceName: r.serviceName, durationMin: r.durationMin, priceCents: r.priceCents, depositCents: r.depositCents, depositPaid: depositPaid(r),
  name: r.name, email: r.email, message: r.message, startsAt: r.startsAt, status: statusNow(r), expiresAt: r.expiresAt,
});

export async function listRequests(creatorId: string, status: StudioRequestStatus | undefined, page: Page) {
  const now = new Date();
  // Somebody who left without paying the deposit never asked anything.
  const asked: Prisma.StudioBookingRequestWhereInput = { OR: [{ depositCents: 0 }, { payments: { some: COUNTED } }] };
  const byStatus: Record<StudioRequestStatus, Prisma.StudioBookingRequestWhereInput> = {
    AWAITING_DEPOSIT: { status: 'AWAITING_DEPOSIT', expiresAt: { gt: now } },
    PENDING: { status: 'PENDING', expiresAt: { gt: now } },
    ACCEPTED: { status: 'ACCEPTED' },
    DECLINED: { status: 'DECLINED' },
    EXPIRED: { AND: [asked, { OR: [{ status: 'EXPIRED' }, { status: 'PENDING', expiresAt: { lte: now } }] }] },
  };
  const where: Prisma.StudioBookingRequestWhereInput = { creatorId, ...(status ? byStatus[status] : { status: { not: 'AWAITING_DEPOSIT' }, ...asked }) };
  const [rows, total] = await Promise.all([
    prisma.studioBookingRequest.findMany({ where, include: WITH_PAYMENTS, orderBy: [{ createdAt: 'desc' }, { id: 'asc' }], skip: page.skip, take: page.limit }),
    prisma.studioBookingRequest.count({ where }),
  ]);
  return { rows: rows.map(toRow), total };
}

async function own(creatorId: string, id: string): Promise<TRequest> {
  const r = await prisma.studioBookingRequest.findFirst({ where: { id, creatorId }, include: WITH_PAYMENTS });
  if (!r) throw notFound('Request');
  return r;
}
export const getRequest = async (creatorId: string, id: string) => toRow(await own(creatorId, id));

const closed = () => conflict('This request is closed.', 'STUDIO_REQUEST_CLOSED');
const unpaid = () => conflict('The deposit is not paid yet.', 'STUDIO_DEPOSIT_NOT_PAID');

/** Says yes once: a client row, an event in the calendar and the answer are saved together. */
export async function acceptRequest(creatorId: string, id: string) {
  const before = await own(creatorId, id);
  if (before.status === 'PENDING' && (await isMakoraClient(creatorId, { source: 'OWN', email: before.email, makoraUserId: null }))) throw makoraClientError();
  const first = await withTarget<boolean>({ requestId: id }, async (tx) => {
    const r = await tx.studioBookingRequest.findUniqueOrThrow({ where: { id } });
    const now = new Date();
    if (r.status === 'ACCEPTED') return false;
    if (r.status === 'AWAITING_DEPOSIT') return unpaid();
    if (r.status !== 'PENDING' || r.expiresAt <= now) return closed();

    await lockCreator(tx, creatorId, 'times');
    const endsAt = new Date(r.startsAt.getTime() + r.durationMin * MINUTE);
    if ((await busyTimes(tx, creatorId, r.startsAt, endsAt, now, id)).length) {
      return conflict('You already have something at this time. Move it first, or decline the request.', 'STUDIO_TIME_TAKEN');
    }
    await lockCreator(tx, creatorId, 'clients');
    const known = await tx.studioClient.findFirst({ where: { creatorId, source: 'OWN', email: r.email }, orderBy: { archivedAt: { sort: 'asc', nulls: 'first' } } });
    // What the creator wrote about a known client stays as it is.
    if (known?.archivedAt) await tx.studioClient.update({ where: { id: known.id }, data: { archivedAt: null, deletedAt: null } });
    const client = known ?? (await tx.studioClient.create({ data: { creatorId, source: 'OWN', name: r.name, email: r.email } }));
    await tx.studioEvent.create({
      data: { creatorId, clientId: client.id, title: r.serviceName, startsAt: r.startsAt, endsAt, source: 'BOOKING_REQUEST', requestId: id },
    });
    await tx.studioBookingRequest.update({ where: { id }, data: { status: 'ACCEPTED', decidedAt: now } });
    return true;
  });
  if (first) await mailRequest(id, 'ACCEPTED', 0);
  return getRequest(creatorId, id);
}

/** Send back the paid deposit of a request that ended. When it fails now, the job tries again. Gives the amount that goes back. */
export async function returnDeposit(requestId: string): Promise<number> {
  const paid = (await prisma.studioPayment.findMany({ where: { AND: [COUNTED, { requestId, method: 'CARD' }] } })).filter((p) => p.status !== 'DISPUTED');
  for (const p of paid) await refundClosedDeposit(p.id).catch((err) => logger.error({ err, paymentId: p.id }, 'deposit refund failed, trying again later'));
  return paid.reduce((n, p) => n + p.amountCents - p.refundedCents, 0);
}

/** Also works after the plan ended, so the client always gets the deposit back. */
export async function declineRequest(creatorId: string, id: string) {
  await own(creatorId, id);
  const first = await withTarget<boolean>({ requestId: id }, async (tx) => {
    const r = await tx.studioBookingRequest.findUniqueOrThrow({ where: { id } });
    if (r.status === 'DECLINED') return false;
    if (r.status === 'AWAITING_DEPOSIT') return unpaid();
    if (r.status !== 'PENDING') return closed();
    await tx.studioBookingRequest.update({ where: { id }, data: { status: 'DECLINED', decidedAt: new Date() } });
    return true;
  });
  if (first) await mailRequest(id, 'DECLINED', await returnDeposit(id));
  return getRequest(creatorId, id);
}

/**
 * Takes an accepted request out of the calendar. Before it starts that cancels the booking: the client hears of
 * it and gets the deposit back. Afterwards only the event goes. Two calls at once do it once.
 */
export async function removeBookedEvent(eventId: string, requestId: string): Promise<void> {
  const cancelled = await withTarget<boolean>({ requestId }, async (tx) => {
    const event = await tx.studioEvent.findUnique({ where: { id: eventId }, select: { startsAt: true } });
    if (!event) return false;
    const r = await tx.studioBookingRequest.findUniqueOrThrow({ where: { id: requestId }, select: { status: true, startsAt: true } });
    await tx.studioEvent.delete({ where: { id: eventId } });
    const now = new Date();
    // The time the client knows counts too, so moving the event into the past does not keep the deposit.
    if (r.status !== 'ACCEPTED' || (event.startsAt <= now && r.startsAt <= now)) return false;
    await tx.studioBookingRequest.update({ where: { id: requestId }, data: { status: 'DECLINED', decidedAt: now } });
    // The only record that it was accepted first. It has the id of the request.
    await tx.auditLog.create({ data: { id: requestId, adminId: null, action: 'STUDIO_BOOKING_CANCELLED', target: `studio-request:${requestId}` } });
    return true;
  });
  if (cancelled) await mailRequest(requestId, 'CANCELLED', await returnDeposit(requestId));
}

/** The creator said yes and cancelled later, instead of declining. */
export const wasCancelled = async (r: Pick<StudioBookingRequest, 'id' | 'status'>): Promise<boolean> =>
  r.status === 'DECLINED' && !!(await prisma.auditLog.findUnique({ where: { id: r.id }, select: { id: true } }));
