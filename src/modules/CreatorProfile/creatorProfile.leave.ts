import httpStatus from 'http-status';
import type { CreatorStatus } from '../../../generated/prisma/client';
import AppError, { codedError } from '../../errors/AppError';
import { logger } from '../../lib/logger';
import { prisma } from '../../lib/prisma';
import { FINAL_STATUSES, LEDGER_STATUS } from '../Booking/booking.constant';
import { ACTIVE_SUB_STATUSES } from '../Plus/plus.constant';
import { closeBookingLink, endOpenRequests, studioLeaveInfo } from '../Studio/studio.leave';
import { lockCreator } from '../Studio/studio.rules';
import { CREATOR_LEAVE_BLOCKED, LEAVE_BLOCK_REASON, TLeaveBlockReason } from './creatorProfile.constant';

// ADR-0015: a creator closes the creator profile. The client account stays; bookings,
// reviews and ledger rows stay as records. Coming back needs a new invite and a new review.

type Tx = Parameters<Parameters<typeof prisma.$transaction>[0]>[0];
type Db = typeof prisma | Tx;

type TLeaveProfile = { id: string; userId: string; status: CreatorStatus; featured: boolean; trusted: boolean; leftAt?: Date | null };

export type TLeaveCheck = {
  canLeave: boolean;
  blockReason: TLeaveBlockReason | null;
  losses: { featured: boolean; trusted: boolean; agencyPlus: boolean };
  /** A Studio plan must be cancelled in the store. Open invoices can still be paid after leaving. */
  studio: { active: boolean; openInvoices: number };
};

/** Free Plus from an agency code: COMP store, no admin granted it. */
const agencyPlusWhere = (userId: string, now: Date) => ({
  userId,
  store: 'COMP' as const,
  grantedById: null,
  status: { in: [...ACTIVE_SUB_STATUSES] },
  OR: [{ periodEnd: null }, { periodEnd: { gt: now } }],
});

/** Why this creator cannot leave yet, or null. */
async function blockReasonFor(db: Db, profile: TLeaveProfile): Promise<TLeaveBlockReason | null> {
  const open = await db.booking.count({ where: { creatorId: profile.id, status: { notIn: FINAL_STATUSES } } });
  if (open > 0) return LEAVE_BLOCK_REASON.activeBookings;
  const owed = await db.ledgerEntry.count({
    where: {
      userId: profile.userId,
      kind: { in: ['TRANSFER', 'PAYOUT'] },
      status: { in: [LEDGER_STATUS.scheduled, LEDGER_STATUS.processing] },
    },
  });
  return owed > 0 ? LEAVE_BLOCK_REASON.pendingPayout : null;
}

export async function leaveCheckFor(db: Db, profile: TLeaveProfile, now: Date): Promise<TLeaveCheck> {
  const blockReason = await blockReasonFor(db, profile);
  const agencyPlus = !!(await db.subscription.findFirst({ where: agencyPlusWhere(profile.userId, now), select: { id: true } }));
  const studio = await studioLeaveInfo(db, profile.id, profile.userId, now);
  return { canLeave: blockReason === null, blockReason, losses: { featured: profile.featured, trusted: profile.trusted, agencyPlus }, studio };
}

export const leaveBlockedError = (blockReason: TLeaveBlockReason) =>
  codedError(
    httpStatus.CONFLICT,
    blockReason === LEAVE_BLOCK_REASON.activeBookings
      ? 'You still have open bookings. Finish them before you leave.'
      : 'You still have money on its way to you. You can leave once it is paid.',
    CREATOR_LEAVE_BLOCKED,
    { blockReason },
  );

/** Throws 409 CREATOR_LEAVE_BLOCKED when the creator has open bookings or money still owed. */
export async function assertCanLeave(db: Db, profile: TLeaveProfile) {
  const reason = await blockReasonFor(db, profile);
  if (reason) throw leaveBlockedError(reason);
}

/**
 * Everything leaving takes away, besides the profile row itself: the agency Plus ends and
 * creator access is cleared (the redemption goes too, so a new code can be redeemed later).
 */
export async function removeCreatorPerks(tx: Tx, userId: string, now: Date) {
  const comp = await tx.subscription.updateMany({
    where: agencyPlusWhere(userId, now),
    data: { status: 'CANCELLED', periodEnd: now },
  });
  const redemption = await tx.creatorAccessRedemption.deleteMany({ where: { userId } });
  await tx.user.update({ where: { id: userId }, data: { creatorAccessAt: null } });
  return { compPlusEnded: comp.count, accessCleared: redemption.count };
}

/** Profile columns set when a creator leaves: hidden everywhere, badges gone. */
export const leftColumns = (now: Date) => ({
  status: 'LEFT' as const,
  leftAt: now,
  featured: false,
  trusted: false,
  online: false,
  availableUntil: null,
});

const LEAVE_SELECT = { id: true, userId: true, status: true, featured: true, trusted: true, leftAt: true } as const;

async function ownProfile(userId: string) {
  const profile = await prisma.creatorProfile.findUnique({ where: { userId }, select: LEAVE_SELECT });
  if (!profile) throw new AppError(httpStatus.NOT_FOUND, 'You do not have a creator profile yet');
  return profile;
}

/** GET /creator/me/leave-check */
export async function getLeaveCheck(userId: string, now = new Date()): Promise<TLeaveCheck> {
  return leaveCheckFor(prisma, await ownProfile(userId), now);
}

/** POST /creator/me/leave. A second tap answers the same as the first. */
export async function leaveMakora(userId: string, now = new Date()) {
  const profile = await ownProfile(userId);
  if (profile.status === 'LEFT') return { status: 'LEFT' as const, leftAt: profile.leftAt ?? now };

  const done = await prisma.$transaction(async (tx) => {
    // The same order as accepting a chat offer: first the creator's times, then the creator's row. An offer that is
    // being accepted now finishes first, and its booking then counts below.
    await lockCreator(tx, profile.id, 'times');
    const check = await leaveCheckFor(tx, profile, now);
    if (check.blockReason) throw leaveBlockedError(check.blockReason);
    // Compare-and-set: only moves on from the status we read, so two taps cannot both run.
    const moved = await tx.creatorProfile.updateMany({ where: { id: profile.id, status: profile.status }, data: leftColumns(now) });
    if (moved.count === 0) return false;
    await closeBookingLink(tx, profile.id);
    const perks = await removeCreatorPerks(tx, userId, now);
    await tx.auditLog.create({
      data: { adminId: null, action: 'CREATOR_LEFT', target: `creator:${profile.id}`, meta: { userId, losses: check.losses, ...perks } },
    });
    return true;
  });

  if (!done) {
    const again = await ownProfile(userId);
    if (again.status === 'LEFT') return { status: 'LEFT' as const, leftAt: again.leftAt ?? now };
    throw new AppError(httpStatus.CONFLICT, 'Your profile changed. Please try again.');
  }
  logger.info({ userId }, 'creator left');
  // Stripe is asked for every deposit, so the answer does not wait for it.
  void endOpenRequests(profile.id, now).catch((err) => logger.error({ err, creatorId: profile.id }, 'open requests not ended after leaving'));
  return { status: 'LEFT' as const, leftAt: now };
}
