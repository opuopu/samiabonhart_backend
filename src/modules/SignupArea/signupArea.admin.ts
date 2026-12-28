import httpStatus from 'http-status';
import AppError from '../../errors/AppError';
import { sendEmail } from '../../lib/email';
import { logger } from '../../lib/logger';
import { notify } from '../../lib/notify';
import { prisma } from '../../lib/prisma';
import { WAITLIST_PACE_MS, WAITLIST_PLACES_MAX } from './signupArea.constant';
import { countPlaces, hasPoint, TArea, TWaiting, waitsFor } from './signupArea.rules';
import { isAreaLimited } from './signupArea.service';

type TOpenCity = { id: string; name: string; label?: string | null };
export type TWaitingPerson = TWaiting & { createdAt: Date; user: { email: string } };

/** The name people see, e.g. "Miami-Dade" for Miami. */
export const cityTitle = (c: { name: string; label?: string | null }) => c.label?.trim() || c.name;

/** People not notified yet, longest waiting first. Holds email addresses: never log the rows. */
export const waitingPeople = (): Promise<TWaitingPerson[]> =>
  prisma.signupWaitlist.findMany({
    where: { notifiedAt: null, user: { deletedAt: null, suspendedAt: null } },
    orderBy: [{ createdAt: 'asc' }, { userId: 'asc' }],
    select: { userId: true, place: true, createdAt: true, user: { select: { email: true, lat: true, lng: true, homeCity: true } } },
  });

/** The people waiting for this city: the one rule for counts, the list, the export and the messages. */
export async function waitingFor(city: TArea): Promise<TWaitingPerson[]> {
  const [people, known] = await Promise.all([waitingPeople(), prisma.city.findMany({ select: { name: true, label: true } })]);
  return people.filter((w) => waitsFor(w, city, known));
}

/** How many people wait for each city. Pass all cities. 0 for a city without coordinates. */
export async function waitingPerCity(cities: TArea[]): Promise<number[]> {
  if (!cities.some(hasPoint)) return cities.map(() => 0);
  const people = await waitingPeople();
  return cities.map((c) => people.filter((w) => waitsFor(w, c, cities)).length);
}

export async function signupAreaOverview() {
  const [limited, people] = await Promise.all([isAreaLimited(), waitingPeople()]);
  return { limited, waiting: people.length, places: countPlaces(people, WAITLIST_PLACES_MAX) };
}

type TPoint = { signupOpen?: boolean; lat?: number | null; lng?: number | null };

/** A city can be open for sign-up only when we know where it is. */
export function assertCanOpen(d: TPoint, saved?: TPoint) {
  if (!d.signupOpen) return;
  if (!hasPoint({ lat: d.lat ?? saved?.lat ?? null, lng: d.lng ?? saved?.lng ?? null })) {
    throw new AppError(httpStatus.BAD_REQUEST, 'Add the latitude and longitude before opening sign-up in this city');
  }
}

export type TTold = 'SENT' | 'FAILED' | 'SKIPPED';

/** Tells one person. The row is claimed first, so nobody hears twice; a refused email frees it for the next try. */
async function tellOne(userId: string, city: TOpenCity): Promise<TTold> {
  const claimedAt = new Date();
  const claimed = await prisma.signupWaitlist.updateMany({ where: { userId, notifiedAt: null }, data: { notifiedAt: claimedAt } });
  if (claimed.count === 0) return 'SKIPPED';

  const title = `Makora is open in ${cityTitle(city)}`;
  const body = `Good news: Makora is now open in ${cityTitle(city)}. Open the app to finish setting up your account.`;
  let sent = false;
  try {
    const user = await prisma.user.findUnique({ where: { id: userId }, select: { email: true, deletedAt: true, suspendedAt: true } });
    if (user && !user.deletedAt && !user.suspendedAt) sent = await sendEmail({ to: user.email, subject: title, text: body });
  } catch (err) {
    logger.warn({ err, cityId: city.id }, 'waitlist email failed');
  }
  if (!sent) {
    await prisma.signupWaitlist.updateMany({ where: { userId, notifiedAt: claimedAt }, data: { notifiedAt: null } });
    return 'FAILED';
  }
  await notify(userId, 'signup.area_open', { cityId: city.id }, { title, body, email: false })
    .catch((err) => logger.warn({ err, cityId: city.id }, 'waitlist notice failed'));
  return 'SENT';
}

const isOn = async (cityId: string) => (await prisma.city.count({ where: { id: cityId, signupOpen: true } })) > 0;

/** Tells people one by one. Stops when the city is switched off meanwhile: those left are told at the next opening. */
async function tellAll(userIds: string[], city: TOpenCity, tellPerson: (userId: string, city: TOpenCity) => Promise<TTold>, kind: string) {
  const count = { SENT: 0, FAILED: 0, SKIPPED: 0 };
  for (const userId of userIds) {
    const result = await isOn(city.id).then((on) => (on ? tellPerson(userId, city) : null)).catch((err) => {
      logger.warn({ err, cityId: city.id, kind }, 'opening message failed');
      return 'FAILED' as const;
    });
    if (!result) break;
    count[result]++;
    if (result !== 'SKIPPED') await new Promise((r) => setTimeout(r, WAITLIST_PACE_MS));
  }
  logger.info({ cityId: city.id, kind, sent: count.SENT, failed: count.FAILED, skipped: count.SKIPPED }, 'opening messages done');
}

/** Runs one after the other, so two cities at once do not double the sending speed. */
let queue: Promise<void> = Promise.resolve();

/** Answers at once; the messages go out in the background. */
export function queueOpening(userIds: string[], city: TOpenCity, tellPerson: (userId: string, city: TOpenCity) => Promise<TTold>, kind: string) {
  if (!userIds.length) return;
  queue = queue.then(() => tellAll(userIds, city, tellPerson, kind))
    .catch((err) => logger.error({ err, cityId: city.id, kind }, 'opening messages stopped'));
}

export const queueWaitlist = (userIds: string[], city: TOpenCity) => queueOpening(userIds, city, tellOne, 'waitlist');
