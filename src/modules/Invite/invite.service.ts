import { randomBytes } from 'crypto';
import httpStatus from 'http-status';
import AppError from '../../errors/AppError';
import { getBusinessRule } from '../../lib/businessRules';
import { prisma } from '../../lib/prisma';
import { grantFields } from '../Credit/credit.service';
import { writeLedger } from '../Payment/payment.ledger';
import { markSignupSource } from '../Referral/signupSource';

const DAY_MS = 24 * 60 * 60 * 1000;
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const newCode = () => Array.from(randomBytes(8), (b) => CODE_CHARS[b % CODE_CHARS.length]).join('');

/** My invite code (created on first call) and what it gives: both people get the same credit, as in redeemInvite. */
export async function getMyInvite(userId: string) {
  const [code, creditCents] = await Promise.all([myCode(userId), getBusinessRule<number>('INVITE_CREDIT_CENTS')]);
  return { code, creditCents };
}

async function myCode(userId: string): Promise<string> {
  const existing = await prisma.invite.findFirst({ where: { inviterId: userId }, orderBy: { createdAt: 'asc' } });
  if (existing) return existing.code;
  for (let i = 0; i < 5; i++) {
    try {
      const created = await prisma.invite.create({ data: { code: newCode(), inviterId: userId } });
      return created.code;
    } catch (e) {
      if ((e as { code?: string }).code !== 'P2002') throw e; // code collision: retry
    }
  }
  throw new AppError(httpStatus.INTERNAL_SERVER_ERROR, 'Could not create an invite code');
}

const redeemReason = (userId: string) => `invite:redeemed:${userId}`;

/** Redeem a code: credit for the new user and the inviter. Once per user, new accounts only, no self-invite. */
export async function redeemInvite(userId: string, rawCode: string, now = new Date()) {
  const code = rawCode.trim().toUpperCase();
  const invite = await prisma.invite.findUnique({ where: { code } });
  if (!invite) throw new AppError(httpStatus.NOT_FOUND, 'Invite code not found');
  if (invite.inviterId === userId) throw new AppError(httpStatus.BAD_REQUEST, 'You cannot use your own invite code');

  const [user, days, amount] = await Promise.all([
    prisma.user.findUnique({ where: { id: userId }, select: { createdAt: true } }),
    getBusinessRule<number>('INVITE_NEW_USER_DAYS'),
    getBusinessRule<number>('INVITE_CREDIT_CENTS'),
  ]);
  if (!user) throw new AppError(httpStatus.UNAUTHORIZED, 'You are not authorized!');
  if (now.getTime() - user.createdAt.getTime() > days * DAY_MS) {
    throw new AppError(httpStatus.BAD_REQUEST, 'Invite codes are for new accounts only');
  }

  return prisma.$transaction(async (tx) => {
    const used = await tx.creditEntry.findFirst({ where: { userId, reason: redeemReason(userId) } });
    if (used) throw new AppError(httpStatus.CONFLICT, 'You already used an invite code');
    const grant = await grantFields(amount, now);
    await tx.creditEntry.createMany({
      data: [
        { userId, reason: redeemReason(userId), ...grant },
        { userId: invite.inviterId, reason: `invite:referral:${userId}`, ...grant },
      ],
    });
    await writeLedger(tx, [
      { userId, kind: 'CREDIT_ISSUE', amountCents: amount, idempotencyKey: `invite:${userId}:redeemer` },
      { userId: invite.inviterId, kind: 'CREDIT_ISSUE', amountCents: amount, idempotencyKey: `invite:${userId}:inviter` },
    ]);
    await markSignupSource(tx, userId, 'FRIEND_INVITE');
    return { creditCents: amount };
  });
}

export const InviteService = { getMyInvite, redeemInvite };
