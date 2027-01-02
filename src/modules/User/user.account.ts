import bcryptJs from 'bcryptjs';
import httpStatus from 'http-status';
import AppError, { codedError } from '../../errors/AppError';
import { logger } from '../../lib/logger';
import { currentPlan } from '../../lib/plus';
import { prisma } from '../../lib/prisma';
import { CODE_PURPOSE } from '../Auth/auth.constant';
import { consumeCode, issueCode } from '../Auth/auth.service';
import { LEDGER_STATUS } from '../Booking/booking.constant';
import { assertCanLeave, leftColumns, removeCreatorPerks } from '../CreatorProfile/creatorProfile.leave';
import { endDataExport, removeDataExport } from '../DataExport/dataExport.service';
import { deleteStripeCustomer } from '../Payment/payment.customer';
import { forgetStudioClient, mailEndedRequests, removeStudioFiles, wipeStudio } from '../Studio/studio.account';
import { deleteUserObjects } from '../Upload/upload.service';
import { DELETE_ACCOUNT_CODES as CODES, OPEN_BOOKING_STATUSES } from './user.constant';

// AUTH-11: delete my account. Personal data is wiped or anonymised; bookings, reviews and the
// ledger stay (money records must be kept) but now point at an anonymous user.

export type TDeleteInput = { password?: string; code?: string; reason?: string };
export type TDeleteContext = { now?: Date };

/** An account with a password confirms with it, every time. A signed-in phone alone is never enough. */
async function assertPassword(passwordHash: string, password: string | undefined) {
  if (!password) throw codedError(httpStatus.FORBIDDEN, 'Enter your password to delete your account.', CODES.passwordRequired);
  if (!(await bcryptJs.compare(password, passwordHash))) {
    throw codedError(httpStatus.FORBIDDEN, 'That password is not right.', CODES.wrongPassword);
  }
}

/** Which plan is running, and whether it is one that only the user can cancel in the App Store or Play Store. */
async function planFields(userId: string, now = new Date()) {
  const plan = await currentPlan(userId, now);
  return { subscriptionTier: plan.tier, storeSubscription: plan.inStore };
}

/** Apple and Google accounts have no password: emails them the code that confirms the deletion. */
export async function sendDeleteCode(userId: string) {
  const user = await prisma.user.findUnique({ where: { id: userId } });
  if (!user || user.deletedAt) throw new AppError(httpStatus.NOT_FOUND, 'User not found.');
  if (user.passwordHash) throw codedError(httpStatus.BAD_REQUEST, 'Enter your password to delete your account.', CODES.passwordRequired);
  // Say so now if the account cannot be deleted yet, before a code is sent.
  await assertCanDelete(userId);
  if (!(await issueCode(user.email.toLowerCase(), CODE_PURPOSE.deleteAccount))) {
    throw new AppError(httpStatus.BAD_GATEWAY, 'We could not send the code. Try again.');
  }
  return { email: user.email, ...(await planFields(userId)) };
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

  if (user.passwordHash) await assertPassword(user.passwordHash, input.password);
  else if (!input.code) throw codedError(httpStatus.FORBIDDEN, 'Enter the code we emailed you to delete your account.', CODES.codeRequired);
  const profile = await assertCanDelete(userId);
  // After the checks above, so a blocked deletion does not use up the code.
  if (!user.passwordHash) await consumeCode(user.email.toLowerCase(), CODE_PURPOSE.deleteAccount, input.code as string);

  const now = ctx.now ?? new Date();
  // Store subscriptions can only be cancelled by the user in the App Store / Play Store.
  const plan = await planFields(userId, now);
  const tag = userId.replace(/-/g, '').slice(0, 20);
  const ended = await prisma.$transaction(async (tx) => {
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
        signupAreaAt: null,
        deletedAt: now,
      },
    });
    await tx.$executeRaw`UPDATE users SET location = NULL WHERE id = ${userId}`;
    await tx.refreshToken.updateMany({ where: { userId, revokedAt: null }, data: { revokedAt: now } });
    await tx.device.deleteMany({ where: { userId } });
    await tx.authCode.deleteMany({ where: { email: user.email } });
    await tx.favorite.deleteMany({ where: { userId } });
    await tx.inspirationItem.deleteMany({ where: { userId } });
    // The files themselves go with the rest of the folder below.
    await tx.attachment.updateMany({ where: { ownerId: userId }, data: { status: 'REMOVED', name: 'Deleted file' } });
    await tx.notification.deleteMany({ where: { userId } });
    await tx.profileView.deleteMany({ where: { OR: [{ viewerId: userId }, { viewedId: userId }] } });
    await tx.emptyStateSeen.deleteMany({ where: { userId } });
    await tx.idempotencyKey.deleteMany({ where: { userId } });
    await tx.creatorAccessRequest.deleteMany({ where: { userId } });
    await tx.userGenre.deleteMany({ where: { userId } });
    await tx.signupWaitlist.deleteMany({ where: { userId } });
    await endDataExport(tx, userId, now);
    await forgetStudioClient(tx, userId);
    let requests: Awaited<ReturnType<typeof wipeStudio>> = [];
    if (profile) {
      requests = await wipeStudio(tx, profile.id, now);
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
          gearCameras: [],
          gearCameraOther: null,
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
    return requests;
  });
  // Reason is kept in the log for product feedback only.
  logger.info({ reason: input.reason?.slice(0, 200) ?? null }, 'account deleted');
  await removeUserMedia(userId);
  await removeDataExport(userId, now);
  if (profile) await removeStudioFiles(profile.id);
  if (ended?.length) await mailEndedRequests(ended);
  // Saved cards go with the account (T-060). Money records keep only the payment intent ids.
  await deleteStripeCustomer(userId, user.stripeCustomerId);
  return { deleted: true, hasActiveSubscription: plan.subscriptionTier !== null, ...plan };
}

/** Best effort: the account is already deleted, so a storage failure is logged and never thrown. */
async function removeUserMedia(userId: string) {
  try {
    await deleteUserObjects(userId);
  } catch (err) {
    logger.warn({ err, userId }, 'account delete: removing stored media failed');
  }
}
