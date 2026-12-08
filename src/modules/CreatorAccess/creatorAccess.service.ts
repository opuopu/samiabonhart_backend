import crypto from 'crypto';
import httpStatus from 'http-status';
import AppError, { codedError } from '../../errors/AppError';
import { getBusinessRule } from '../../lib/businessRules';
import { CONTACT_BLOCKED_MESSAGE, checkContact } from '../../lib/contactBlocker';
import { Page, str } from '../../lib/pagination';
import { prisma } from '../../lib/prisma';
import { tell } from '../../lib/tell';
import { withAudit } from '../Admin/admin.audit';
import { ACCESS_ERROR, CREATOR_CODE_RULE, normalizeCode } from './creatorAccess.constant';

type Tx = Parameters<Parameters<typeof prisma.$transaction>[0]>[0];

const isUniqueClash = (err: unknown) => (err as { code?: string } | null)?.code === 'P2002';

/** CREATOR_CODE_REQUIRED from BusinessRule. A missing row counts as required. */
export async function isCodeRequired(): Promise<boolean> {
  const v = await getBusinessRule<unknown>(CREATOR_CODE_RULE).catch(() => true);
  return v !== false && v !== 'false';
}

const accessRow = (userId: string) =>
  prisma.user.findUnique({ where: { id: userId }, select: { role: true, creatorAccessAt: true } });

/** { required, granted } for GET /me and the status route. Admins always count as granted. */
export async function accessFor(userId: string) {
  const [required, user] = await Promise.all([isCodeRequired(), accessRow(userId)]);
  return { required, granted: !!user?.creatorAccessAt || user?.role === 'ADMIN' };
}

/** Throws 403 CREATOR_ACCESS_REQUIRED when the rule is on and the user has no creator access. */
export async function assertCreatorAccess(userId: string): Promise<void> {
  if (!(await isCodeRequired())) return;
  const user = await accessRow(userId);
  if (user?.creatorAccessAt || user?.role === 'ADMIN') return;
  throw codedError(httpStatus.FORBIDDEN, 'You need a creator access code first.', ACCESS_ERROR.required);
}

const requestView = (r: { status: string; reason: string | null } | null) =>
  r ? { status: r.status, reason: r.reason } : null;

const latestRequest = (userId: string) =>
  prisma.creatorAccessRequest.findFirst({ where: { userId }, orderBy: { createdAt: 'desc' } });

// ---------------- user ----------------

async function status(userId: string) {
  const [access, request] = await Promise.all([accessFor(userId), latestRequest(userId)]);
  return { ...access, request: requestView(request) };
}

async function redeem(userId: string, rawCode: string) {
  const code = normalizeCode(rawCode);
  try {
    return await prisma.$transaction(async (tx) => {
      const user = await tx.user.findUnique({
        where: { id: userId },
        select: { creatorAccessAt: true, creatorAccessRedemption: { select: { code: { select: { code: true } } } } },
      });
      if (!user) throw new AppError(httpStatus.NOT_FOUND, 'User not found');
      // Same user, same code again: answer as before, count nothing.
      if (user.creatorAccessRedemption?.code.code === code) return { granted: true };
      if (user.creatorAccessAt || user.creatorAccessRedemption) {
        throw codedError(httpStatus.CONFLICT, 'You already have creator access.', ACCESS_ERROR.alreadyGranted);
      }

      const row = await tx.creatorAccessCode.findUnique({ where: { code } });
      if (!row || !row.active) throw codedError(httpStatus.NOT_FOUND, 'That code is not valid.', ACCESS_ERROR.invalid);
      if (row.expiresAt && row.expiresAt.getTime() <= Date.now()) {
        throw codedError(httpStatus.GONE, 'That code has expired.', ACCESS_ERROR.expired);
      }
      // Atomic use: only counts while there is room left.
      const used = await tx.$executeRaw`
        UPDATE "creator_access_codes" SET "usedCount" = "usedCount" + 1, "updatedAt" = now()
        WHERE "id" = ${row.id} AND "active" = true
          AND ("maxUses" IS NULL OR "usedCount" < "maxUses")
          AND ("expiresAt" IS NULL OR "expiresAt" > now())`;
      if (used === 0) throw codedError(httpStatus.CONFLICT, 'That code has been used up.', ACCESS_ERROR.usedUp);

      await tx.creatorAccessRedemption.create({ data: { codeId: row.id, userId } });
      await tx.user.update({ where: { id: userId }, data: { creatorAccessAt: new Date() } });
      return { granted: true };
    });
  } catch (err) {
    // Two redeems from the same user at once: the loser rolls back (no extra use counted).
    if (isUniqueClash(err)) {
      const mine = await prisma.creatorAccessRedemption.findUnique({ where: { userId }, include: { code: { select: { code: true } } } });
      if (mine?.code.code === code) return { granted: true };
      throw codedError(httpStatus.CONFLICT, 'You already have creator access.', ACCESS_ERROR.alreadyGranted);
    }
    throw err;
  }
}

type TRequestInput = { name: string; city: string; socialUrl?: string; note?: string };

async function createRequest(userId: string, input: TRequestInput) {
  if (checkContact(input.note).blocked) throw new AppError(httpStatus.BAD_REQUEST, CONTACT_BLOCKED_MESSAGE);
  return prisma.$transaction(async (tx) => {
    // One PENDING request per user, even with two taps at once.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`creator-access:${userId}`}))`;
    const user = await tx.user.findUnique({ where: { id: userId }, select: { creatorAccessAt: true } });
    if (!user) throw new AppError(httpStatus.NOT_FOUND, 'User not found');
    if (user.creatorAccessAt) throw codedError(httpStatus.CONFLICT, 'You already have creator access.', ACCESS_ERROR.alreadyGranted);
    const pending = await tx.creatorAccessRequest.findFirst({ where: { userId, status: 'PENDING' } });
    if (pending) throw codedError(httpStatus.CONFLICT, 'Your request is already waiting for review.', ACCESS_ERROR.requestPending);
    return tx.creatorAccessRequest.create({
      data: { userId, name: input.name, city: input.city, socialUrl: input.socialUrl ?? null, note: input.note ?? null },
    });
  });
}

// ---------------- admin ----------------

type Q = Record<string, unknown>;

/** Reads of codes and requests are logged too (they show private data). */
const logView = (adminId: string, action: string, target: string, meta?: Record<string, unknown>) =>
  prisma.auditLog.create({ data: { adminId, action, target, meta: meta as object | undefined } });

const userBrief = { select: { id: true, handle: true, displayName: true, email: true } } as const;

async function listCodes(adminId: string, p: Page) {
  const [rows, total] = await Promise.all([
    prisma.creatorAccessCode.findMany({ skip: p.skip, take: p.limit, orderBy: { createdAt: 'desc' } }),
    prisma.creatorAccessCode.count(),
  ]);
  await logView(adminId, 'CREATOR_CODE_LIST', 'creator-codes');
  return { rows, total };
}

const randomCode = () => `MK-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;

async function createCode(adminId: string, d: { code?: string; note?: string; maxUses?: number; expiresAt?: Date }) {
  const code = d.code ? normalizeCode(d.code) : randomCode();
  try {
    return await withAudit(adminId, 'CREATOR_CODE_CREATE', `creator-code:${code}`, { note: d.note, maxUses: d.maxUses, expiresAt: d.expiresAt }, (tx) =>
      tx.creatorAccessCode.create({
        data: { code, note: d.note ?? null, maxUses: d.maxUses ?? null, expiresAt: d.expiresAt ?? null, createdById: adminId },
      }));
  } catch (err) {
    if (isUniqueClash(err)) throw codedError(httpStatus.CONFLICT, 'That code already exists.', ACCESS_ERROR.codeTaken);
    throw err;
  }
}

async function updateCode(adminId: string, id: string, d: { note?: string | null; maxUses?: number | null; expiresAt?: Date | null; active?: boolean }) {
  const found = await prisma.creatorAccessCode.findUnique({ where: { id } });
  if (!found) throw new AppError(httpStatus.NOT_FOUND, 'Code not found');
  return withAudit(adminId, 'CREATOR_CODE_UPDATE', `creator-code:${found.code}`, { ...d }, (tx) =>
    tx.creatorAccessCode.update({ where: { id }, data: d }));
}

async function listRedemptions(adminId: string, id: string, p: Page) {
  const found = await prisma.creatorAccessCode.findUnique({ where: { id } });
  if (!found) throw new AppError(httpStatus.NOT_FOUND, 'Code not found');
  const where = { codeId: id };
  const [rows, total] = await Promise.all([
    prisma.creatorAccessRedemption.findMany({ where, skip: p.skip, take: p.limit, orderBy: { createdAt: 'desc' }, include: { user: userBrief } }),
    prisma.creatorAccessRedemption.count({ where }),
  ]);
  await logView(adminId, 'CREATOR_CODE_REDEMPTIONS_VIEW', `creator-code:${found.code}`);
  return { rows, total };
}

const STATUSES = ['PENDING', 'APPROVED', 'DECLINED'] as const;
type TStatus = (typeof STATUSES)[number];

async function listRequests(adminId: string, p: Page, q: Q) {
  const s = str(q.status)?.toUpperCase();
  if (s && !STATUSES.includes(s as TStatus)) throw new AppError(httpStatus.BAD_REQUEST, 'status must be PENDING, APPROVED or DECLINED');
  const where = s ? { status: s as TStatus } : {};
  const [rows, total] = await Promise.all([
    prisma.creatorAccessRequest.findMany({ where, skip: p.skip, take: p.limit, orderBy: { createdAt: 'desc' }, include: { user: userBrief } }),
    prisma.creatorAccessRequest.count({ where }),
  ]);
  await logView(adminId, 'CREATOR_REQUEST_LIST', 'creator-access-requests', s ? { status: s } : undefined);
  return { rows, total };
}

/** Moves a PENDING request on; a second click finds it no longer PENDING. */
async function review(tx: Tx, id: string, data: { status: TStatus; reason?: string | null; reviewedById: string }) {
  const moved = await tx.creatorAccessRequest.updateMany({ where: { id, status: 'PENDING' }, data });
  if (moved.count === 0) {
    const exists = await tx.creatorAccessRequest.findUnique({ where: { id }, select: { id: true } });
    if (!exists) throw new AppError(httpStatus.NOT_FOUND, 'Request not found');
    throw codedError(httpStatus.CONFLICT, 'This request was already reviewed.', ACCESS_ERROR.notPending);
  }
  return tx.creatorAccessRequest.findUniqueOrThrow({ where: { id } });
}

async function approve(adminId: string, id: string) {
  const row = await withAudit(adminId, 'CREATOR_REQUEST_APPROVE', `creator-request:${id}`, undefined, async (tx) => {
    const r = await review(tx, id, { status: 'APPROVED', reason: null, reviewedById: adminId });
    await tx.user.updateMany({ where: { id: r.userId, creatorAccessAt: null }, data: { creatorAccessAt: new Date() } });
    return r;
  });
  tell(row.userId, 'access.approved', { requestId: row.id }, 'You can now set up as a creator', 'Your Makora creator request was approved. Open the app to set up your creator profile.');
  return row;
}

async function decline(adminId: string, id: string, reason: string) {
  const row = await withAudit(adminId, 'CREATOR_REQUEST_DECLINE', `creator-request:${id}`, { reason }, (tx) =>
    review(tx, id, { status: 'DECLINED', reason, reviewedById: adminId }));
  tell(row.userId, 'access.declined', { requestId: row.id, reason }, 'Your creator request', `Your Makora creator request was not approved. Reason: ${reason}`);
  return row;
}

export const CreatorAccessService = {
  status, redeem, createRequest,
  listCodes, createCode, updateCode, listRedemptions, listRequests, approve, decline,
};
