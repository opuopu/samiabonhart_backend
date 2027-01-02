import { randomBytes } from 'crypto';
import httpStatus from 'http-status';
import { codedError } from '../../errors/AppError';
import { logger } from '../../lib/logger';
import { isStudio } from '../../lib/plus';
import { prisma } from '../../lib/prisma';
import { ruleBool, ruleNumber } from '../../lib/ruleNumber';
import { lockCreator, StudioTx } from './studio.rules';
import { addDays, dayStart, DAY_MS, localDay } from './studio.time';
import { announceRequest, mailRequest } from './studioBooking.notice';
import { depositPaid, serviceDeposit, statusNow, wasCancelled } from './studioBooking.service';
import { busyTimes, freeStarts } from './studioBooking.times';
import type { TBookInput } from './studioBooking.validation';
import { checkPending } from './studioInvoice.public';
import { cardAccount, startStudioCheckout } from './studioPayment.service';
import { isMakoraClient } from './studio.rules';

// The booking page of a creator, no login (ADR-0026).

const MINUTE = 60_000;
/** An unpaid deposit keeps the time this long. */
const HOLD_MS = 30 * MINUTE;
const MAX_DAYS_AHEAD = 365;
const TOKEN = /^[A-Za-z0-9_-]{32,128}$/;
const HANDLE = /^[a-z0-9_.]{1,64}$/;

const gone = () => codedError(httpStatus.NOT_FOUND, 'This link does not work.', 'STUDIO_LINK_INVALID');
const noService = () => codedError(httpStatus.NOT_FOUND, 'This service is not available any more.', 'STUDIO_SERVICE_GONE');
const newToken = () => randomBytes(32).toString('base64url');

/** The creator behind a link that works now. Every reason why it does not gives the same answer. */
async function loadLink(rawHandle: string) {
  const handle = rawHandle.toLowerCase();
  if (!HANDLE.test(handle) || !(await ruleBool('STUDIO_ENABLED'))) throw gone();
  const c = await prisma.creatorProfile.findFirst({
    where: { user: { handle, deletedAt: null, suspendedAt: null }, status: { notIn: ['SUSPENDED', 'LEFT'] }, studio: { bookingLinkOn: true } },
    select: {
      id: true, userId: true, displayName: true, status: true, payoutReady: true, payoutAccountRef: true,
      user: { select: { handle: true, deletedAt: true, suspendedAt: true } }, studio: { select: { businessName: true, timeZone: true } },
    },
  });
  if (!c?.studio || !(await isStudio(c.userId))) throw gone();
  return {
    creatorId: c.id, handle: c.user.handle, account: cardAccount(c),
    head: { creatorName: c.displayName, businessName: c.studio.businessName || c.displayName, timeZone: c.studio.timeZone },
  };
}
type TLink = Awaited<ReturnType<typeof loadLink>>;

/** An active service that can be booked now: one with a deposit needs a creator who can take cards. */
async function bookable(db: StudioTx | typeof prisma, link: TLink, serviceId: string) {
  const s = await db.studioService.findFirst({ where: { id: serviceId, creatorId: link.creatorId, active: true } });
  const depositCents = s && serviceDeposit(s, link.account);
  if (!s || depositCents === null) throw noService();
  return { ...s, depositCents: depositCents as number };
}

export async function viewBookingPage(handle: string) {
  const link = await loadLink(handle);
  const services = await prisma.studioService.findMany({ where: { creatorId: link.creatorId, active: true }, orderBy: [{ sort: 'asc' }, { createdAt: 'asc' }] });
  return {
    ...link.head, handle: link.handle,
    services: services.filter((s) => serviceDeposit(s, link.account) !== null).map((s) => ({ id: s.id, name: s.name, durationMin: s.durationMin, priceCents: s.priceCents, depositPct: s.depositPct })),
  };
}

/** Free starts on one day of the page's zone. Hours and vacation are read each time, inside the lock when booking. */
async function startsOn(db: StudioTx | typeof prisma, link: TLink, day: string, durationMin: number, now: Date): Promise<number[]> {
  const { timeZone } = link.head;
  if (day > addDays(localDay(now, timeZone), MAX_DAYS_AHEAD)) return [];
  const c = await db.creatorProfile.findUniqueOrThrow({ where: { id: link.creatorId }, select: { availability: true, vacationUntil: true } });
  const from = dayStart(day, timeZone);
  const to = new Date(dayStart(addDays(day, 1), timeZone).getTime() + DAY_MS);
  const busy = await busyTimes(db, link.creatorId, from, to, now);
  return freeStarts({ ...c, day, timeZone, durationMin, busy, now });
}

export async function bookingSlots(handle: string, q: { serviceId: string; date: string }, now = new Date()) {
  const link = await loadLink(handle);
  const service = await bookable(prisma, link, q.serviceId);
  return { ...link.head, slots: (await startsOn(prisma, link, q.date, service.durationMin, now)).map((t) => new Date(t).toISOString()) };
}

/** Same answer as a real request, for a form that only a robot fills in. */
export const ignoredRequest = () => ({ token: newToken(), checkoutUrl: null });

export async function askForTime(handle: string, input: TBookInput) {
  const link = await loadLink(handle);
  const answerHours = Math.max(1, await ruleNumber('STUDIO_REQUEST_EXPIRY_HOURS'));
  const row = await prisma.$transaction(async (tx) => {
    await lockCreator(tx, link.creatorId, 'times');
    const now = new Date();
    // Switched off or deleted while the page was open.
    if (!(await tx.studioProfile.findFirst({ where: { creatorId: link.creatorId, bookingLinkOn: true }, select: { creatorId: true } }))) throw gone();
    const s = await bookable(tx, link, input.serviceId);
    const starts = await startsOn(tx, link, localDay(input.startsAt, link.head.timeZone), s.durationMin, now);
    if (!starts.includes(input.startsAt.getTime())) throw codedError(httpStatus.CONFLICT, 'This time was just taken. Choose another one.', 'STUDIO_TIME_TAKEN');
    const wait = s.depositCents > 0 ? HOLD_MS : answerHours * 60 * MINUTE;
    return tx.studioBookingRequest.create({
      data: {
        creatorId: link.creatorId, serviceId: s.id, serviceName: s.name, durationMin: s.durationMin, priceCents: s.priceCents, depositCents: s.depositCents,
        name: input.name, email: input.email, message: input.message ?? '', startsAt: input.startsAt, publicToken: newToken(),
        status: s.depositCents > 0 ? 'AWAITING_DEPOSIT' : 'PENDING', expiresAt: new Date(Math.min(now.getTime() + wait, input.startsAt.getTime())),
      },
    });
  });

  let checkoutUrl: string | null = null;
  if (row.depositCents > 0) {
    try {
      checkoutUrl = (await startStudioCheckout({ target: { requestId: row.id }, returnPath: `/book/request/${row.publicToken}` })).checkoutUrl;
    } catch (err) {
      // Nobody got a link to pay, so the time is free again.
      await prisma.studioBookingRequest.deleteMany({ where: { id: row.id, status: 'AWAITING_DEPOSIT', payments: { none: {} } } });
      throw err;
    }
  }
  // R1: this answer is the same for everybody, or it would tell a stranger who the clients of this creator are.
  // Only the owner of the address is told, by email. A deposit paid anyway goes straight back.
  void tellAfter(row).catch((err) => logger.warn({ err, requestId: row.id }, 'booking request notices failed'));
  return { token: row.publicToken, checkoutUrl };
}

async function tellAfter(row: { id: string; creatorId: string; email: string; depositCents: number }) {
  if (row.depositCents === 0) return announceRequest(row.id, 0);
  if (await isMakoraClient(row.creatorId, { source: 'OWN', email: row.email, makoraUserId: null })) await mailRequest(row.id, 'USE_MAKORA', 0);
}

const loadRequest = (publicToken: string) =>
  prisma.studioBookingRequest.findUnique({
    where: { publicToken },
    include: { payments: true, creator: { select: { displayName: true, user: { select: { handle: true, deletedAt: true } }, studio: { select: { businessName: true, timeZone: true } } } } },
  });

/** Stays readable when the link is off or the plan ended: the visitor may have paid. */
export async function viewRequest(token: string) {
  let r = TOKEN.test(token) ? await loadRequest(token) : null;
  if (!r || r.creator.user.deletedAt) throw gone();

  let checkoutUrl: string | null = null;
  if (r.status === 'AWAITING_DEPOSIT') {
    // Back from Stripe the webhook may still be on its way. Both calls below read the payment there.
    if (r.expiresAt > new Date()) {
      checkoutUrl = await startStudioCheckout({ target: { requestId: r.id }, returnPath: `/book/request/${token}` }).then((x) => x.checkoutUrl, (err) => {
        logger.info({ err, requestId: r?.id }, 'no checkout for this booking request');
        return null;
      });
    } else await checkPending(r.payments);
    r = (await loadRequest(token)) ?? r;
  }
  const status = statusNow(r);
  return {
    creatorName: r.creator.displayName,
    businessName: r.creator.studio?.businessName || r.creator.displayName,
    timeZone: r.creator.studio?.timeZone ?? 'America/New_York',
    status,
    /** With DECLINED: it was accepted before, and the creator cancelled. */
    cancelled: await wasCancelled(r),
    handle: r.creator.user.handle,
    serviceName: r.serviceName,
    durationMin: r.durationMin,
    priceCents: r.priceCents,
    depositCents: r.depositCents,
    depositPaid: depositPaid(r),
    name: r.name,
    startsAt: r.startsAt,
    checkoutUrl: status === 'AWAITING_DEPOSIT' ? checkoutUrl : null,
  };
}
