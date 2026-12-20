import httpStatus from 'http-status';
import type { Prisma } from '../../../generated/prisma/client';
import config from '../../config';
import AppError, { codedError } from '../../errors/AppError';
import { Page, str } from '../../lib/pagination';
import { prisma } from '../../lib/prisma';
import { withAudit } from '../Admin/admin.audit';
import { ensureReferralCode } from './referral.code';
import { normalizeCode, REFERRAL_ERROR, referralTerms } from './referral.constant';
import { COUNTED_BOOKING, openCreator, referralQuote } from './referral.discount';
import { markSignupSource } from './signupSource';

type Db = Prisma.TransactionClient;

// ---------- creator ----------

/** GET /referrals/mine */
async function mine(userId: string) {
  const creator = await prisma.creatorProfile.findUnique({ where: { userId }, select: { id: true, userId: true, displayName: true, status: true } });
  if (creator?.status !== 'APPROVED') {
    throw codedError(httpStatus.FORBIDDEN, 'Your creator profile is not approved yet.', REFERRAL_ERROR.notCreator);
  }
  const referred = { referredByCreatorId: creator.id };
  const [row, user, terms, signups, booked] = await Promise.all([
    ensureReferralCode(creator),
    prisma.user.findUnique({ where: { id: userId }, select: { handle: true } }),
    referralTerms(),
    prisma.user.count({ where: referred }),
    prisma.user.count({ where: { ...referred, clientBookings: { some: { creatorId: creator.id, acceptedAt: { not: null } } } } }),
  ]);
  const url = `${config.site_url}/c/${encodeURIComponent(user?.handle ?? '')}?code=${row.code}`;
  return { code: row.code, url, active: row.active, signups, booked, ...terms };
}

// ---------- client ----------

/** The creator behind a code that works right now. The same answer for unknown, switched off and closed. */
async function creatorOf(db: Db, rawCode: string) {
  const row = await db.creatorReferralCode.findUnique({ where: { code: normalizeCode(rawCode) } });
  const creator = row?.active ? await openCreator(db, row.creatorId) : null;
  if (!creator) throw codedError(httpStatus.NOT_FOUND, 'That code is not valid.', REFERRAL_ERROR.invalid);
  return creator;
}

const codeView = async (c: { id: string; displayName: string; handle: string }) => ({
  valid: true as const, creatorId: c.id, creatorName: c.displayName, handle: c.handle, ...(await referralTerms()),
});

/** GET /referrals/check (public) */
const check = async (rawCode: string) => codeView(await creatorOf(prisma, rawCode));

/** POST /referrals/redeem: links a new client to the creator, once and for good. */
async function redeem(userId: string, rawCode: string) {
  const { creator, alreadyLinked } = await prisma.$transaction(async (tx) => {
    // Locks the user's row, as a booking does: a booking made at the same moment is seen below.
    await tx.user.updateMany({ where: { id: userId }, data: { updatedAt: new Date() } });
    const creator = await creatorOf(tx, rawCode);
    if (creator.userId === userId) throw codedError(httpStatus.BAD_REQUEST, 'You cannot use your own code.', REFERRAL_ERROR.own);
    const user = await tx.user.findUnique({ where: { id: userId }, select: { referredByCreatorId: true, referredAt: true } });
    if (!user) throw new AppError(httpStatus.UNAUTHORIZED, 'You are not authorized!');
    if (user.referredByCreatorId === creator.id) return { creator, alreadyLinked: true };
    if (user.referredByCreatorId || user.referredAt) {
      throw codedError(httpStatus.CONFLICT, 'You already used a creator code.', REFERRAL_ERROR.already);
    }
    if (await tx.booking.findFirst({ where: { clientId: userId, ...COUNTED_BOOKING }, select: { id: true } })) {
      throw codedError(httpStatus.CONFLICT, 'Creator codes are for new clients only.', REFERRAL_ERROR.notNew);
    }
    await tx.user.updateMany({ where: { id: userId, referredByCreatorId: null }, data: { referredByCreatorId: creator.id, referredAt: new Date() } });
    await markSignupSource(tx, userId, 'CREATOR_CODE');
    return { creator, alreadyLinked: false };
  });
  return { ...(await codeView(creator)), alreadyLinked };
}

/** GET /referrals/quote: what the booking screen shows. The booking itself checks again. Public screens know a creator by the user id, so both ids work. */
async function quote(clientId: string, q: { creatorId: string; priceCents: number }) {
  const terms = await referralTerms();
  const byUser = await prisma.creatorProfile.findUnique({ where: { userId: q.creatorId }, select: { id: true } });
  const { discountCents, reason } = await referralQuote(prisma, { clientId, creatorId: byUser?.id ?? q.creatorId, priceCents: q.priceCents }, terms);
  return { discountCents, minBookingCents: terms.minBookingCents, reason };
}

// ---------- admin ----------

const adminSelect = {
  id: true, creatorId: true, code: true, active: true,
  creator: { select: { userId: true, displayName: true, user: { select: { handle: true } }, _count: { select: { referredClients: true } } } },
} satisfies Prisma.CreatorReferralCodeSelect;

type TAdminRow = Prisma.CreatorReferralCodeGetPayload<{ select: typeof adminSelect }>;

async function withStats(rows: TAdminRow[]) {
  const ids = rows.map((r) => r.creatorId);
  if (ids.length === 0) return [];
  const [booked, money] = await Promise.all([
    prisma.booking.findMany({
      where: { creatorId: { in: ids }, acceptedAt: { not: null }, client: { referredByCreatorId: { in: ids } } },
      distinct: ['creatorId', 'clientId'],
      select: { creatorId: true, client: { select: { referredByCreatorId: true } } },
    }),
    prisma.ledgerEntry.findMany({
      where: { kind: { in: ['REFERRAL_DISCOUNT', 'REFERRAL_RETURN'] }, booking: { creatorId: { in: ids } } },
      select: { kind: true, amountCents: true, booking: { select: { creatorId: true } } },
    }),
  ]);
  return rows.map(({ creator, ...r }) => ({
    ...r,
    userId: creator.userId,
    displayName: creator.displayName,
    handle: creator.user.handle,
    signups: creator._count.referredClients,
    firstBookings: booked.filter((b) => b.creatorId === r.creatorId && b.client.referredByCreatorId === r.creatorId).length,
    discountCents: money
      .filter((e) => e.booking?.creatorId === r.creatorId)
      .reduce((n, e) => n + (e.kind === 'REFERRAL_DISCOUNT' ? e.amountCents : -e.amountCents), 0),
  }));
}

async function list(p: Page, query: Record<string, unknown>) {
  const q = str(query.q)?.trim();
  const like = { contains: q, mode: 'insensitive' as const };
  const where: Prisma.CreatorReferralCodeWhereInput = q
    ? { OR: [{ code: like }, { creator: { displayName: like } }, { creator: { user: { handle: like } } }] }
    : {};
  const [rows, total] = await Promise.all([
    prisma.creatorReferralCode.findMany({ where, select: adminSelect, orderBy: [{ createdAt: 'desc' }, { id: 'asc' }], skip: p.skip, take: p.limit }),
    prisma.creatorReferralCode.count({ where }),
  ]);
  return { rows: await withStats(rows), total };
}

async function setActive(adminId: string, id: string, active: boolean) {
  const found = await prisma.creatorReferralCode.findUnique({ where: { id }, select: { code: true } });
  if (!found) throw new AppError(httpStatus.NOT_FOUND, 'Referral code not found');
  const row = await withAudit(adminId, 'REFERRAL_CODE_UPDATE', `referral-code:${found.code}`, { active }, (tx) =>
    tx.creatorReferralCode.update({ where: { id }, data: { active }, select: adminSelect }));
  return (await withStats([row]))[0];
}

export const ReferralService = { mine, check, redeem, quote, list, setActive };
