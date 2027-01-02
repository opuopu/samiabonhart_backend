import httpStatus from 'http-status';
import type { Prisma, StudioEventSource } from '../../../generated/prisma/client';
import AppError from '../../errors/AppError';
import { prisma } from '../../lib/prisma';
import { removeBookedEvent } from './studioBooking.service';
import { refundableDeposit } from './studioPayment.service';
import { syncMakoraClients } from './studio.clients.service';
import { notFound, ownClient, studioSettings } from './studio.rules';
import { addDays, DAY_MS, dayStart, localDay } from './studio.time';
import { TEventCreate, TEventUpdate } from './studio.validation';

const MINUTE = 60_000;
const MAX_RANGE_DAYS = 370;
const MAX_EVENT_DAYS = 31;
/** More than this in one range is cut off at the end. */
const MAX_ITEMS = 1000;

const INCLUDE = { client: { select: { name: true } }, request: { select: { payments: true } } } satisfies Prisma.StudioEventInclude;
type TEvent = Prisma.StudioEventGetPayload<{ include: typeof INCLUDE }>;

export type TCalendarItem = {
  kind: 'BOOKING' | 'EVENT';
  id: string;
  title: string;
  startsAt: Date;
  endsAt: Date;
  place: string | null;
  clientId: string | null;
  clientName: string | null;
  status: string | null;
  /** Own event, or one from the booking link. Null for a Makora booking. */
  source: StudioEventSource | null;
  requestId: string | null;
};

const toEvent = (e: TEvent) => ({
  id: e.id,
  title: e.title,
  clientId: e.clientId,
  clientName: e.client?.name ?? null,
  startsAt: e.startsAt,
  endsAt: e.endsAt,
  place: e.place,
  reminderMin: e.reminderMin,
  source: e.source,
  requestId: e.requestId,
  /** What goes back to the client when this event is deleted before it starts. */
  depositPaidCents: refundableDeposit(e.request?.payments ?? []),
});

/** Accepted Makora bookings and own events that touch this time, oldest first. */
export async function calendarItems(creatorId: string, from: Date, to: Date): Promise<TCalendarItem[]> {
  await syncMakoraClients(creatorId);
  const [events, bookings] = await Promise.all([
    prisma.studioEvent.findMany({
      where: { creatorId, startsAt: { lt: to }, endsAt: { gt: from } }, include: { client: INCLUDE.client }, orderBy: { startsAt: 'asc' }, take: MAX_ITEMS,
    }),
    prisma.booking.findMany({
      where: {
        creatorId,
        acceptedAt: { not: null },
        status: { in: ['ACCEPTED', 'ON_THE_WAY', 'STARTED', 'DELIVERED', 'CHANGES_REQUESTED', 'DISPUTED', 'RELEASED'] },
        // The end is not stored; the longest session is shorter than a day.
        startsAt: { lt: to, gt: new Date(from.getTime() - DAY_MS) },
      },
      select: { id: true, clientId: true, offerTitle: true, startsAt: true, durationMin: true, placeText: true, status: true },
      orderBy: { startsAt: 'asc' },
      take: MAX_ITEMS,
    }),
  ]);
  const people = bookings.length
    ? await prisma.studioClient.findMany({ where: { creatorId, makoraUserId: { in: bookings.map((b) => b.clientId) } }, select: { id: true, name: true, makoraUserId: true } })
    : [];
  const clientOf = new Map(people.map((p) => [p.makoraUserId, p]));
  const items: TCalendarItem[] = [
    ...events.map((e) => ({
      kind: 'EVENT' as const, id: e.id, title: e.title, startsAt: e.startsAt, endsAt: e.endsAt, place: e.place,
      clientId: e.clientId, clientName: e.client?.name ?? null, status: null, source: e.source, requestId: e.requestId,
    })),
    ...bookings
      .map((b) => ({
        kind: 'BOOKING' as const, id: b.id, title: b.offerTitle, startsAt: b.startsAt, endsAt: new Date(b.startsAt.getTime() + b.durationMin * MINUTE), place: b.placeText,
        clientId: clientOf.get(b.clientId)?.id ?? null, clientName: clientOf.get(b.clientId)?.name ?? null, status: b.status, source: null, requestId: null,
      }))
      .filter((b) => b.endsAt > from),
  ];
  return items.sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime());
}

/** What is on today, where the creator lives. */
export async function todayItems(creatorId: string, timeZone: string, now = new Date()) {
  const today = localDay(now, timeZone);
  return calendarItems(creatorId, dayStart(today, timeZone), dayStart(addDays(today, 1), timeZone));
}

async function calendar(creatorId: string, range: { from: Date | string; to: Date | string }) {
  const { timeZone } = await studioSettings(creatorId);
  const from = typeof range.from === 'string' ? dayStart(range.from, timeZone) : range.from;
  const to = typeof range.to === 'string' ? dayStart(addDays(range.to, 1), timeZone) : range.to;
  if (to <= from) throw new AppError(httpStatus.BAD_REQUEST, 'The end must be after the start.');
  if (to.getTime() - from.getTime() > MAX_RANGE_DAYS * DAY_MS) throw new AppError(httpStatus.BAD_REQUEST, 'Ask for one year or less.');
  return calendarItems(creatorId, from, to);
}

function assertTimes(startsAt: Date, endsAt: Date) {
  if (endsAt <= startsAt) throw new AppError(httpStatus.BAD_REQUEST, 'The end must be after the start.');
  if (endsAt.getTime() - startsAt.getTime() > MAX_EVENT_DAYS * DAY_MS) throw new AppError(httpStatus.BAD_REQUEST, `An event can last up to ${MAX_EVENT_DAYS} days.`);
}

/** A reminder whose time has already passed is not sent, so saving an event never sets one off at once. */
const reminderState = (startsAt: Date, reminderMin: number | null | undefined, now = new Date()) =>
  reminderMin != null && startsAt.getTime() - reminderMin * MINUTE <= now.getTime() ? now : null;

async function createEvent(creatorId: string, input: TEventCreate) {
  assertTimes(input.startsAt, input.endsAt);
  if (input.clientId) await ownClient(creatorId, input.clientId);
  const row = await prisma.studioEvent.create({
    data: { creatorId, ...input, reminderSentAt: reminderState(input.startsAt, input.reminderMin) },
    include: INCLUDE,
  });
  return toEvent(row);
}

async function findOwn(creatorId: string, id: string) {
  const row = await prisma.studioEvent.findFirst({ where: { id, creatorId }, include: INCLUDE });
  if (!row) throw notFound('Event');
  return row;
}

const getEvent = async (creatorId: string, id: string) => toEvent(await findOwn(creatorId, id));

async function updateEvent(creatorId: string, id: string, input: TEventUpdate) {
  const row = await findOwn(creatorId, id);
  const startsAt = input.startsAt ?? row.startsAt;
  const reminderMin = input.reminderMin === undefined ? row.reminderMin : input.reminderMin;
  assertTimes(startsAt, input.endsAt ?? row.endsAt);
  if (input.clientId && input.clientId !== row.clientId) await ownClient(creatorId, input.clientId);
  const moved = startsAt.getTime() !== row.startsAt.getTime() || reminderMin !== row.reminderMin;
  return toEvent(
    await prisma.studioEvent.update({
      where: { id },
      data: { ...input, ...(moved ? { reminderSentAt: reminderState(startsAt, reminderMin) } : {}) },
      include: INCLUDE,
    }),
  );
}

async function removeEvent(creatorId: string, id: string) {
  const row = await findOwn(creatorId, id);
  if (row.requestId) await removeBookedEvent(id, row.requestId);
  else await prisma.studioEvent.deleteMany({ where: { id } });
  return { id };
}

export const StudioCalendarService = { calendar, createEvent, getEvent, updateEvent, removeEvent };
