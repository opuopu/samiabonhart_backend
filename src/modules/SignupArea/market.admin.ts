import httpStatus from 'http-status';
import AppError from '../../errors/AppError';
import { sendEmail } from '../../lib/email';
import { logger } from '../../lib/logger';
import { notify } from '../../lib/notify';
import { Page } from '../../lib/pagination';
import { prisma } from '../../lib/prisma';
import { withAudit } from '../Admin/admin.audit';
import { cityTitle, queueOpening, queueWaitlist, TTold, TWaitingPerson, waitingFor, waitingPeople } from './signupArea.admin';
import { inArea, TArea } from './signupArea.rules';

// Admin side of the markets (ADR-0025): counts per city, the messages when a city opens, and who waits.

/** Approved creators and those in review, without closed or suspended accounts. */
const marketCreators = () =>
  prisma.creatorProfile.findMany({
    where: { status: { in: ['APPROVED', 'PENDING'] }, user: { deletedAt: null, suspendedAt: null } },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select: {
      userId: true, status: true, city: true, idStatus: true, payoutReady: true, notifyOnOpen: true, openToldAt: true,
      user: { select: { lat: true, lng: true, homeCity: true } },
    },
  });
type TMarketCreator = Awaited<ReturnType<typeof marketCreators>>[number];

/** Same place rule as marketOpen: the saved point, else the profile's city, else the home city. */
const worksIn = (c: TMarketCreator, city: TArea) =>
  inArea({ lat: c.user.lat, lng: c.user.lng, homeCity: c.city?.trim() || c.user.homeCity }, city);

/** Gets the opening message: approved, wants it, and not told before. */
const toTell = (c: TMarketCreator) => c.status === 'APPROVED' && c.notifyOnOpen && !c.openToldAt;

/** Per city, in the order given. A creator near two cities counts in both. */
export async function creatorsPerCity(cities: TArea[]) {
  const creators = await marketCreators();
  return cities.map((city) => {
    const here = creators.filter((c) => worksIn(c, city));
    const approved = here.filter((c) => c.status === 'APPROVED');
    return {
      approvedCreators: approved.length,
      creatorsInReview: here.length - approved.length,
      /** Exactly the creators openingAudience() finds. */
      creatorsToAsk: here.filter(toTell).length,
    };
  });
}

/** Who hears that this city opens. Someone on both lists gets the creator message only. */
export async function openingAudience(city: TArea) {
  const [creators, waiting] = await Promise.all([marketCreators(), waitingFor(city)]);
  const creatorIds = creators.filter((c) => toTell(c) && worksIn(c, city)).map((c) => c.userId);
  const told = new Set(creatorIds);
  return { creators: creatorIds, clients: waiting.filter((w) => !told.has(w.userId)).map((w) => w.userId) };
}
export type TAudience = Awaited<ReturnType<typeof openingAudience>>;

/**
 * Claimed first, so nobody hears twice. The app notice (with push) and the email do not wait for each other.
 * Only when neither worked is the claim freed, for the next opening or "Email this city".
 */
async function tellCreator(userId: string, city: { id: string; name: string; label?: string | null }): Promise<TTold> {
  const claimedAt = new Date();
  const claimed = await prisma.creatorProfile.updateMany({
    where: { userId, status: 'APPROVED', notifyOnOpen: true, openToldAt: null },
    data: { openToldAt: claimedAt },
  });
  if (claimed.count === 0) return 'SKIPPED';

  const place = cityTitle(city);
  const title = `Makora is open in ${place}`;
  let told = false;
  try {
    const [user, profile] = await Promise.all([
      prisma.user.findUnique({ where: { id: userId }, select: { email: true, deletedAt: true, suspendedAt: true } }),
      prisma.creatorProfile.findUnique({ where: { userId }, select: { idStatus: true, payoutReady: true } }),
    ]);
    const ready = profile?.idStatus === 'VERIFIED' && profile.payoutReady;
    const body = ready
      ? `Good news: Makora is now open in ${place}. Clients near you can now find your profile and send you booking requests.`
      : `Good news: Makora is now open in ${place}. Open the app to finish your ID check and payout setup, so clients can find and book you.`;
    if (user && !user.deletedAt && !user.suspendedAt) {
      const failed = (what: string) => (err: unknown) => {
        logger.warn({ err, cityId: city.id }, `creator opening ${what} failed`);
        return false;
      };
      const noticed = await notify(userId, 'creator.market_open', { cityId: city.id }, { title, body, email: false }).then(() => true, failed('notice'));
      const mailed = await sendEmail({ to: user.email, subject: title, text: body }).catch(failed('email'));
      told = noticed || mailed;
    }
  } catch (err) {
    logger.warn({ err, cityId: city.id }, 'creator opening message failed');
  }
  if (!told) {
    await prisma.creatorProfile.updateMany({ where: { userId, openToldAt: claimedAt }, data: { openToldAt: null } });
    return 'FAILED';
  }
  // Also on the waiting list: this was their message about the city.
  await prisma.signupWaitlist.updateMany({ where: { userId, notifiedAt: null }, data: { notifiedAt: claimedAt } })
    .catch((err) => logger.warn({ err, cityId: city.id }, 'waitlist row not closed'));
  return 'SENT';
}

/** Run after the city is saved as On. */
export function announceOpening(city: { id: string; name: string; label?: string | null }, audience: TAudience) {
  queueOpening(audience.creators, city, tellCreator, 'creators');
  queueWaitlist(audience.clients, city);
}

/**
 * "Email this city": everyone still waiting for it, and approved creators there who were not told yet.
 * People still unsent after a restart are found again, so it can be used again. `queued` counts the clients.
 */
export async function notifyWaitlist(adminId: string, cityId: string) {
  const city = await prisma.city.findUnique({ where: { id: cityId } });
  if (!city) throw new AppError(httpStatus.NOT_FOUND, 'City not found');
  if (!city.signupOpen) throw new AppError(httpStatus.CONFLICT, 'Open sign-up in this city first');
  const audience = await openingAudience(city);
  const [clients, creators] = [audience.clients.length, audience.creators.length];
  await withAudit(adminId, 'WAITLIST_NOTIFY', `city:${cityId}`, { count: clients, creators }, async () => undefined);
  announceOpening(city, audience);
  return { queued: clients, creators };
}

// ----- who waits -----

const waitingRow = (w: TWaitingPerson) => ({
  userId: w.userId,
  place: w.place?.trim() || w.user.homeCity?.trim() || null,
  email: w.user.email,
  createdAt: w.createdAt,
});

async function waitingRows(cityId?: string) {
  if (!cityId) return (await waitingPeople()).map(waitingRow);
  const city = await prisma.city.findUnique({ where: { id: cityId } });
  if (!city) throw new AppError(httpStatus.NOT_FOUND, 'City not found');
  return (await waitingFor(city)).map(waitingRow);
}

export async function listWaiting(p: Page, cityId?: string) {
  const all = await waitingRows(cityId);
  return { rows: all.slice(p.skip, p.skip + p.limit), total: all.length };
}

/** Always quoted. A cell a spreadsheet could run as a formula gets a leading quote mark. */
export function csvCell(value: string | null): string {
  const v = value ?? '';
  const safe = /^\s*[=+\-@]/.test(v) || /^[\t\r\n]/.test(v) ? `'${v}` : v;
  return `"${safe.replace(/"/g, '""')}"`;
}

/** The export holds email addresses, so it is written to the audit log (without them) before it is sent. */
export async function waitingCsv(adminId: string, cityId?: string): Promise<string> {
  const rows = await waitingRows(cityId);
  await withAudit(adminId, 'WAITLIST_EXPORT', cityId ? `city:${cityId}` : 'signup-waitlist', { count: rows.length }, async () => undefined);
  const lines = rows.map((r) => [r.userId, r.place, r.email, r.createdAt.toISOString()].map(csvCell).join(','));
  return ['userId,place,email,createdAt', ...lines].join('\r\n') + '\r\n';
}
