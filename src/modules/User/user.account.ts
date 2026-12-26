import bcryptJs from 'bcryptjs';
import httpStatus from 'http-status';
import AppError, { codedError } from '../../errors/AppError';
import { logger } from '../../lib/logger';
import { isPlus } from '../../lib/plus';
import { prisma } from '../../lib/prisma';
import { LEDGER_STATUS } from '../Booking/booking.constant';
import { assertCanLeave, leftColumns, removeCreatorPerks } from '../CreatorProfile/creatorProfile.leave';
import { deleteStripeCustomer } from '../Payment/payment.customer';
import { deleteUserObjects } from '../Upload/upload.service';
import { DELETE_ACCOUNT_CODES as CODES, OPEN_BOOKING_STATUSES, RECENT_SIGNIN_MINUTES } from './user.constant';

// AUTH-11: delete my account. Personal data is wiped or anonymised; bookings, reviews and the
// ledger stay (money records must be kept) but now point at an anonymous user.

export type TDeleteInput = { password?: string; reason?: string };
/** Seconds since epoch when the access token was issued (JWT `iat`). */
export type TDeleteContext = { tokenIssuedAt?: number; now?: Date };

/** Password users confirm with their password; anyone may instead have signed in very recently. */
export function assertReauth(passwordHash: string | null, passwordOk: boolean | null, ctx: TDeleteContext) {
  if (passwordOk === false) throw codedError(httpStatus.FORBIDDEN, 'That password is not right.', CODES.wrongPassword);
  if (passwordOk === true) return;
  const now = (ctx.now ?? new Date()).getTime();
  const recent = !!ctx.tokenIssuedAt && now - ctx.tokenIssuedAt * 1000 <= RECENT_SIGNIN_MINUTES * 60_000;
  if (recent) return;
  throw codedError(
    httpStatus.FORBIDDEN,
    passwordHash ? 'Enter your password to delete your account.' : 'Please sign in again, then delete your account.',
    CODES.reauthRequired,
  );
}

/**
 * Throws a coded 409 when the account still has an open booking or money waiting to be paid out.
 * A creator gets the same block as leaving (409 CREATOR_LEAVE_BLOCKED, ADR-0015).
 */
export async function assertCanDelete(userId: string) {
  const profile = await prisma.creatorProfile.findUnique({
    where: { userId },
    select: { id: true, userId: true, status: true, featured: true, trusted: true, leftAt: true },
  });
  if (profile && profile.status !== 'LEFT') await assertCanLeave(prisma, profile);
  const open = await prisma.booking.count({ where: { status: { in: [...OPEN_BOOKING_STATUSES] }, clientId: userId } });
  if (open > 0) {
    throw codedError(httpStatus.CONFLICT, 'You have an open booking. Finish or cancel it before deleting your account.', CODES.openBooking);
  }
  const payout = await prisma.ledgerEntry.count({
    where: { userId, kind: 'TRANSFER', status: { in: [LEDGER_STATUS.scheduled, LEDGER_STATUS.processing] } },
  });
  if (payout > 0) {
    throw codedError(httpStatus.CONFLICT, 'You have a payout on its way. You can delete your account once it is paid.', CODES.pendingPayout);
  }
  return profile;
}

export async function deleteMyAccount(userId: string, input: TDeleteInput, ctx: TDeleteContext = {}) {
  const user = await prisma.user.findUnique({ where: { id: userId } });
  if (!user || user.deletedAt) throw new AppError(httpStatus.NOT_FOUND, 'User not found.');

  const passwordOk = input.password && user.passwordHash ? await bcryptJs.compare(input.password, user.passwordHash) : input.password ? false : null;
  assertReauth(user.passwordHash, passwordOk, ctx);
  const profile = await assertCanDelete(userId);

  const now = ctx.now ?? new Date();
  // Store subscriptions can only be cancelled by the user in the App Store / Play Store.
  const hasActiveSubscription = await isPlus(userId, now);
  const tag = userId.replace(/-/g, '').slice(0, 20);
  await prisma.$transaction(async (tx) => {
    await tx.user.update({
      where: { id: userId },
      data: {
        email: `deleted-${userId}@deleted.invalid`,
        handle: `deleted_${tag}`,
        passwordHash: null,
        appleSub: null,
        googleSub: null,
        emailVerifiedAt: null,
        birthday: null,
        displayName: 'Deleted user',
        avatarUrl: null,
        bio: '',
        interests: [],
        placeName: null,
        lat: null,
        lng: null,
        homeCity: null,
        notificationPrefs: {},
        privateBrowsing: false,
        publicProfile: false,
        stripeCustomerId: null,
        phone: null,
        phoneVerifiedAt: null,
        marketingOptIn: false,
        marketingOptInAt: null,
        deletedAt: now,
      },
    });
    await tx.$executeRaw`UPDATE users SET location = NULL WHERE id = ${userId}`;
    await tx.refreshToken.updateMany({ where: { userId, revokedAt: null }, data: { revokedAt: now } });
    await tx.device.deleteMany({ where: { userId } });
    await tx.authCode.deleteMany({ where: { email: user.email } });
    await tx.favorite.deleteMany({ where: { userId } });
    await tx.inspirationItem.deleteMany({ where: { userId } });
    await tx.notification.deleteMany({ where: { userId } });
    await tx.profileView.deleteMany({ where: { OR: [{ viewerId: userId }, { viewedId: userId }] } });
    await tx.emptyStateSeen.deleteMany({ where: { userId } });
    await tx.idempotencyKey.deleteMany({ where: { userId } });
    await tx.creatorAccessRequest.deleteMany({ where: { userId } });
    await tx.userGenre.deleteMany({ where: { userId } });
    if (profile) {
      await tx.creatorProfile.update({
        where: { id: profile.id },
        data: {
          displayName: 'Deleted creator',
          bio: '',
          city: null,
          skills: [],
          languages: [],
          gear: [],
          gearCamera: null,
          gearModel: null,
          ...leftColumns(profile.leftAt ?? now),
          availability: {},
          vacationUntil: null,
        },
      });
      // Same as leaving (ADR-0015): agency Plus ends, creator access is cleared.
      const perks = await removeCreatorPerks(tx, userId, now);
      await tx.auditLog.create({
        data: { adminId: null, action: 'CREATOR_ACCOUNT_DELETED', target: `creator:${profile.id}`, meta: { userId, ...perks } },
      });
      await tx.offer.updateMany({ where: { creatorId: profile.id }, data: { active: false } });
      await tx.portfolioItem.deleteMany({ where: { creatorId: profile.id } });
      await tx.favorite.deleteMany({ where: { creatorId: profile.id } });
      await tx.creatorGenre.deleteMany({ where: { creatorId: profile.id } });
    }
  });
  // Reason is kept in the log for product feedback only.
  logger.info({ reason: input.reason?.slice(0, 200) ?? null }, 'account deleted');
  await removeUserMedia(userId);
  // Saved cards go with the account (T-060). Money records keep only the payment intent ids.
  await deleteStripeCustomer(userId, user.stripeCustomerId);
  return { deleted: true, hasActiveSubscription };
}

/** Best effort: the account is already deleted, so a storage failure is logged and never thrown. */
async function removeUserMedia(userId: string) {
  try {
    await deleteUserObjects(userId);
  } catch (err) {
    logger.warn({ err, userId }, 'account delete: removing stored media failed');
  }
}

/** JWT `iat` (seconds) of the bearer token. The token is already verified by auth(). */
export function tokenIssuedAt(authorization?: string): number | undefined {
  if (!authorization) return undefined;
  const token = authorization.startsWith('Bearer ') ? authorization.slice(7).trim() : authorization.trim();
  const part = token.split('.')[1];
  if (!part) return undefined;
  try {
    const payload = JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) as { iat?: unknown };
    return typeof payload.iat === 'number' ? payload.iat : undefined;
  } catch {
    return undefined;
  }
}
