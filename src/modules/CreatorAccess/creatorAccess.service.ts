import crypto from 'crypto';
import httpStatus from 'http-status';
import AppError, { codedError } from '../../errors/AppError';
import { getBusinessRule } from '../../lib/businessRules';
import { CONTACT_BLOCKED_MESSAGE, firstBlockedField } from '../../lib/contactBlocker';
import { sendEmail } from '../../lib/email';
import { logger } from '../../lib/logger';
import { Page, str } from '../../lib/pagination';
import { prisma } from '../../lib/prisma';
import { ruleNumber } from '../../lib/ruleNumber';
import { withAudit } from '../Admin/admin.audit';
import { markSignupSource } from '../Referral/signupSource';
import {
  ACCESS_ERROR, COMP_PRODUCT, CREATOR_CODE_RULE, PERSONAL_ALPHABET, PERSONAL_LENGTH, PERSONAL_PREFIX, normalizeCode,
} from './creatorAccess.constant';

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

const DAY_MS = 24 * 60 * 60 * 1000;

/** The user's free Plus from an agency code or an admin grant (latest row). */
export const compPlusFor = (db: Tx | typeof prisma, userId: string) =>
  db.subscription.findFirst({ where: { userId, store: 'COMP' }, orderBy: { createdAt: 'desc' } });

/** Date a declined creator may submit again, or null when nothing blocks them. */
export async function canReapplyAt(p: { status: string; declinedAt: Date | null }): Promise<Date | null> {
  if (p.status !== 'REJECTED' || !p.declinedAt) return null;
  return new Date(p.declinedAt.getTime() + (await ruleNumber('CREATOR_REAPPLY_DAYS')) * DAY_MS);
}

// ---------------- user ----------------

async function status(userId: string) {
  const [access, request, redemption, comp, creator] = await Promise.all([
    accessFor(userId),
    latestRequest(userId),
    prisma.creatorAccessRedemption.findUnique({ where: { userId }, select: { code: { select: { kind: true, agencyName: true } } } }),
    compPlusFor(prisma, userId),
    prisma.creatorProfile.findUnique({ where: { userId }, select: { status: true, declineReason: true, declinedAt: true } }),
  ]);
  return {
    ...access,
    kind: redemption?.code.kind ?? null,
    agencyName: redemption?.code.agencyName ?? null,
    plusUntil: comp?.periodEnd ?? null,
    plus: comp ? { periodEnd: comp.periodEnd, active: comp.status === 'ACTIVE' && !!comp.periodEnd && comp.periodEnd > new Date() } : null,
    request: requestView(request),
    review: creator
      ? { status: creator.status, declineReason: creator.declineReason, canReapplyAt: await canReapplyAt(creator) }
      : null,
  };
}

type TCodeRow = { kind: 'AGENCY' | 'PERSONAL'; agencyName: string | null; active: boolean; expiresAt: Date | null; maxUses: number | null; usedCount: number };

/** Same checks and error codes for check and redeem. */
function assertUsable<T extends TCodeRow>(row: T | null): T {
  if (!row || !row.active) throw codedError(httpStatus.NOT_FOUND, 'That code is not valid.', ACCESS_ERROR.invalid);
  if (row.expiresAt && row.expiresAt.getTime() <= Date.now()) {
    throw codedError(httpStatus.GONE, 'That code has expired.', ACCESS_ERROR.expired);
  }
  if (row.maxUses !== null && row.usedCount >= row.maxUses) {
    throw codedError(httpStatus.CONFLICT, 'That code has been used up.', ACCESS_ERROR.usedUp);
  }
  return row;
}

/** Public, before sign-up: checks a code without using it. */
async function check(rawCode: string) {
  const row = assertUsable(await prisma.creatorAccessCode.findUnique({ where: { code: normalizeCode(rawCode) } }));
  return { valid: true, kind: row.kind, agencyName: row.agencyName ?? null };
}

const grantView = (code: { kind: string; agencyName: string | null }, comp: { periodEnd: Date | null } | null) => ({
  granted: true,
  kind: code.kind,
  agencyName: code.agencyName ?? null,
  plusUntil: comp?.periodEnd ?? null,
});

/** Free Plus from a code: one COMP subscription per user (grantedById null = from a code). */
async function grantCodePlus(tx: Tx, userId: string, days: number) {
  const had = await tx.subscription.findFirst({ where: { userId, store: 'COMP', grantedById: null } });
  if (had) return had;
  return tx.subscription.create({
    data: {
      userId, store: 'COMP', product: COMP_PRODUCT, period: 'ANNUAL', status: 'ACTIVE', trial: false,
      periodEnd: new Date(Date.now() + days * DAY_MS),
    },
  });
}

async function redeem(userId: string, rawCode: string) {
  const code = normalizeCode(rawCode);
  const plusDays = await ruleNumber('AGENCY_PLUS_DAYS');
  const again = async () => {
    const mine = await prisma.creatorAccessRedemption.findUnique({ where: { userId }, include: { code: true } });
    if (mine?.code.code !== code) return null;
    return grantView(mine.code, await compPlusFor(prisma, userId));
  };
  try {
    return await prisma.$transaction(async (tx) => {
      const user = await tx.user.findUnique({
        where: { id: userId },
        select: { creatorAccessAt: true, creatorAccessRedemption: { select: { code: { select: { code: true } } } } },
      });
      if (!user) throw new AppError(httpStatus.NOT_FOUND, 'User not found');
      // Same user, same code again: answer as before, count nothing.
      if (user.creatorAccessRedemption?.code.code === code) return 'AGAIN' as const;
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
      await markSignupSource(tx, userId, row.kind === 'AGENCY' ? 'AGENCY_CODE' : 'PERSONAL_INVITE');
      const comp = row.grantsPlus ? await grantCodePlus(tx, userId, plusDays) : await compPlusFor(tx, userId);
      return grantView(row, comp);
    }).then(async (out) => (out === 'AGAIN' ? (await again()) ?? { granted: true, kind: null, agencyName: null, plusUntil: null } : out));
  } catch (err) {
    // Two redeems from the same user at once: the loser rolls back (no extra use counted).
    if (isUniqueClash(err)) {
      const same = await again();
      if (same) return same;
      throw codedError(httpStatus.CONFLICT, 'You already have creator access.', ACCESS_ERROR.alreadyGranted);
    }
    throw err;
  }
}

type TRequestInput = {
  name: string; city: string; email?: string;
  whatYouCreate?: string; workUrl?: string; note?: string; socialUrl?: string;
};

/** The same answer whether a request was saved or a PENDING one already existed. */
const REQUEST_RECEIVED = { status: 'PENDING' as const };

/** Works with or without a login. A second PENDING request from the same email creates nothing. */
async function createRequest(userId: string | undefined, input: TRequestInput) {
  const note = input.whatYouCreate ?? input.note ?? null;
  const socialUrl = input.workUrl ?? input.socialUrl ?? null;
  if (firstBlockedField({ name: input.name, note })) throw new AppError(httpStatus.BAD_REQUEST, CONTACT_BLOCKED_MESSAGE);

  const user = userId
    ? await prisma.user.findUnique({ where: { id: userId }, select: { email: true, creatorAccessAt: true } })
    : null;
  if (userId && !user) throw new AppError(httpStatus.NOT_FOUND, 'User not found');
  if (user?.creatorAccessAt) throw codedError(httpStatus.CONFLICT, 'You already have creator access.', ACCESS_ERROR.alreadyGranted);
  const email = (input.email ?? user?.email ?? '').trim().toLowerCase();
  if (!email) throw new AppError(httpStatus.BAD_REQUEST, 'Email is required');

  return prisma.$transaction(async (tx) => {
    // One PENDING request per email, even with two taps at once.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`creator-access:${email}`}))`;
    const pending = await tx.creatorAccessRequest.findFirst({
      where: { status: 'PENDING', OR: [{ email }, ...(userId ? [{ userId }] : [])] },
      select: { id: true },
    });
    if (pending) return REQUEST_RECEIVED;
    await tx.creatorAccessRequest.create({
      data: { userId: userId ?? null, email, name: input.name, city: input.city, socialUrl, note },
    });
    return REQUEST_RECEIVED;
  });
}

// ---------------- admin ----------------

type Q = Record<string, unknown>;

/** Reads of codes and requests are logged too (they show private data). */
const logView = (adminId: string, action: string, target: string, meta?: Record<string, unknown>) =>
  prisma.auditLog.create({ data: { adminId, action, target, meta: meta as object | undefined } });

const userBrief = { select: { id: true, handle: true, displayName: true, email: true } } as const;

/** Codes with stats: sent = redemptions, approved = redeemers whose creator profile is APPROVED. */
async function listCodes(adminId: string, p: Page, q: Q = {}) {
  const kind = str(q.kind)?.toUpperCase();
  if (kind && kind !== 'AGENCY' && kind !== 'PERSONAL') throw new AppError(httpStatus.BAD_REQUEST, 'kind must be AGENCY or PERSONAL');
  const state = str(q.state)?.toLowerCase();
  if (state && state !== 'unused' && state !== 'used') throw new AppError(httpStatus.BAD_REQUEST, 'state must be unused or used');
  const contains = { contains: str(q.q)?.trim() ?? '', mode: 'insensitive' as const };
  const where = {
    ...(kind ? { kind: kind as 'AGENCY' | 'PERSONAL' } : {}),
    ...(state ? { usedCount: state === 'used' ? { gt: 0 } : 0 } : {}),
    ...(contains.contains
      ? { OR: [{ code: contains }, { agencyName: contains }, { personName: contains }, { city: contains }, { email: contains }, { note: contains }] }
      : {}),
  };
  const [codes, total] = await Promise.all([
    prisma.creatorAccessCode.findMany({
      // Codes from one bulk call share a time, so the id keeps the pages stable.
      where, skip: p.skip, take: p.limit, orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
      include: { _count: { select: { redemptions: true } } },
    }),
    prisma.creatorAccessCode.count({ where }),
  ]);
  const approved = codes.length
    ? await prisma.creatorAccessRedemption.groupBy({
      by: ['codeId'],
      where: { codeId: { in: codes.map((c) => c.id) }, user: { creator: { status: 'APPROVED' } } },
      _count: { _all: true },
    })
    : [];
  const approvedBy = new Map(approved.map((a) => [a.codeId, a._count._all]));
  const rows = codes.map(({ _count, ...c }) => ({ ...c, stats: { sent: _count.redemptions, approved: approvedBy.get(c.id) ?? 0 } }));
  // The search text may be a name or an email, so it is not logged.
  await logView(adminId, 'CREATOR_CODE_LIST', 'creator-codes', kind || state ? { kind, state } : undefined);
  return { rows, total };
}

const randomCode = () => `MK-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;

const personalCode = () =>
  PERSONAL_PREFIX + Array.from({ length: PERSONAL_LENGTH }, () => PERSONAL_ALPHABET[crypto.randomInt(PERSONAL_ALPHABET.length)]).join('');

/** A free MKR-XXXXXX code (checked first, so a clash never aborts the transaction). */
async function newPersonalCode(tx: Tx): Promise<string> {
  for (let i = 0; i < 8; i++) {
    const code = personalCode();
    if (!(await tx.creatorAccessCode.findUnique({ where: { code }, select: { id: true } }))) return code;
  }
  throw new AppError(httpStatus.INTERNAL_SERVER_ERROR, 'Could not make a unique code. Please try again.');
}

type TPerson = { personName?: string; city?: string; email?: string };
type TCreateCode = TPerson & {
  code?: string; kind?: 'AGENCY' | 'PERSONAL'; agencyName?: string; note?: string; maxUses?: number; expiresAt?: Date; grantsPlus?: boolean;
};

async function createCode(adminId: string, d: TCreateCode) {
  const kind = d.kind ?? 'AGENCY';
  const code = d.code ? normalizeCode(d.code) : randomCode();
  // Personal codes work once (ADR-0013).
  const maxUses = kind === 'PERSONAL' ? 1 : d.maxUses ?? null;
  const agencyName = kind === 'AGENCY' ? d.agencyName ?? null : null;
  const grantsPlus = d.grantsPlus ?? kind === 'AGENCY';
  const person = { personName: d.personName ?? null, city: d.city ?? null, email: d.email ?? null };
  try {
    return await withAudit(adminId, 'CREATOR_CODE_CREATE', `creator-code:${code}`, { kind, agencyName, note: d.note, maxUses, expiresAt: d.expiresAt, grantsPlus }, (tx) =>
      tx.creatorAccessCode.create({
        data: { code, kind, agencyName, ...person, grantsPlus, note: d.note ?? null, maxUses, expiresAt: d.expiresAt ?? null, createdById: adminId },
      }));
  } catch (err) {
    if (isUniqueClash(err)) throw codedError(httpStatus.CONFLICT, 'That code already exists.', ACCESS_ERROR.codeTaken);
    throw err;
  }
}

/** One PERSONAL code per person, all or nothing (ADR-0021). */
async function bulkCodes(adminId: string, d: { grantsPlus?: boolean; expiresAt?: Date; people: TPerson[] }) {
  const grantsPlus = d.grantsPlus ?? false;
  const make = () => {
    const picked = new Set<string>();
    while (picked.size < d.people.length) picked.add(personalCode());
    const codes = [...picked];
    return withAudit(adminId, 'CREATOR_CODE_BULK_CREATE', 'creator-codes', { count: codes.length, codes, grantsPlus, expiresAt: d.expiresAt }, async (tx) => {
      const rows = await tx.creatorAccessCode.createManyAndReturn({
        data: d.people.map((p, i) => ({
          code: codes[i], kind: 'PERSONAL' as const, maxUses: 1, personName: p.personName ?? null, city: p.city ?? null, email: p.email ?? null,
          grantsPlus, expiresAt: d.expiresAt ?? null, createdById: adminId,
        })),
      });
      // Same order as the people that were sent in.
      const byCode = new Map(rows.map((r) => [r.code, r]));
      return codes.map((c) => byCode.get(c)!);
    });
  };
  // A clash with an older code undoes the whole batch, so try again with new codes.
  for (let i = 0; i < 3; i++) {
    try {
      return await make();
    } catch (err) {
      if (!isUniqueClash(err)) throw err;
    }
  }
  throw new AppError(httpStatus.INTERNAL_SERVER_ERROR, 'Could not make unique codes. Please try again.');
}

/** Emails an unused PERSONAL code. sentAt is saved only after the email was accepted (ADR-0021). */
async function sendCode(adminId: string, id: string, toEmail?: string) {
  const row = await prisma.creatorAccessCode.findUnique({ where: { id } });
  if (!row) throw new AppError(httpStatus.NOT_FOUND, 'Code not found');
  const refuse = (why: string) => codedError(httpStatus.CONFLICT, why, ACCESS_ERROR.notSendable);
  if (row.kind !== 'PERSONAL') throw refuse('Only personal codes can be sent by email.');
  if (!row.active) throw refuse('This code is switched off.');
  if (row.usedCount > 0) throw refuse('This code was already used.');
  if (row.expiresAt && row.expiresAt.getTime() <= Date.now()) throw refuse('This code has expired.');
  const to = toEmail ?? row.email;
  if (!to) throw new AppError(httpStatus.BAD_REQUEST, 'Email is required');

  const accepted = await sendEmail(inviteEmail(to, row.personName, "You're invited to join Makora as a creator.", row.code)).catch((err) => {
    logger.warn({ err, codeId: id }, 'creator code email failed');
    return false;
  });
  if (!accepted) throw codedError(httpStatus.BAD_GATEWAY, 'The email could not be sent. Please try again.', ACCESS_ERROR.emailFailed);
  return withAudit(adminId, 'CREATOR_CODE_SEND', `creator-code:${row.code}`, undefined, (tx) =>
    tx.creatorAccessCode.update({ where: { id }, data: { email: to, sentAt: new Date() } }));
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

const mail = (to: string, subject: string, text: string) =>
  void sendEmail({ to, subject, text }).catch((err) => logger.warn({ err, subject }, 'creator access email failed'));

/** The invitation email with a personal code in it. */
const inviteEmail = (to: string, name: string | null, intro: string, code: string) => ({
  to,
  subject: "You're invited to Makora",
  text: [
    name ? `Hi ${name},` : 'Hi,',
    intro,
    `Your personal invite code: ${code}`,
    'Open the Makora app, choose to join as a creator and enter this code. It works once.',
    'Welcome to Makora!',
  ].join('\n\n'),
});

/** Approve: makes a one-time PERSONAL code, links it to the request and emails it. */
async function approve(adminId: string, id: string) {
  const row = await withAudit(adminId, 'CREATOR_REQUEST_APPROVE', `creator-request:${id}`, undefined, async (tx) => {
    const asked = await review(tx, id, { status: 'APPROVED', reason: null, reviewedById: adminId });
    const code = await tx.creatorAccessCode.create({
      data: {
        code: await newPersonalCode(tx), kind: 'PERSONAL', maxUses: 1, note: `Invitation request ${id}`, createdById: adminId,
        personName: asked.name, city: asked.city, email: asked.email, grantsPlus: false,
      },
    });
    const r = await tx.creatorAccessRequest.update({ where: { id }, data: { codeId: code.id } });
    return { ...r, code: code.code, codeId: code.id };
  });
  const invite = inviteEmail(row.email, row.name, 'Good news: your request to join Makora as a creator was approved.', row.code);
  // Marked as sent only when the email was accepted. Never holds up or fails the approval.
  void sendEmail(invite)
    .then(async (accepted) => {
      if (accepted) await prisma.creatorAccessCode.update({ where: { id: row.codeId }, data: { sentAt: new Date() } });
    })
    .catch((err) => logger.warn({ err, codeId: row.codeId }, 'creator invite email failed'));
  return row;
}

async function decline(adminId: string, id: string, reason: string) {
  const row = await withAudit(adminId, 'CREATOR_REQUEST_DECLINE', `creator-request:${id}`, { reason }, (tx) =>
    review(tx, id, { status: 'DECLINED', reason, reviewedById: adminId }));
  mail(
    row.email,
    'Your Makora invitation request',
    [
      `Hi ${row.name},`,
      'Thank you for your interest in creating on Makora. We are not able to send you an invitation right now.',
      'We grow city by city and look again at new requests as we do, so you are welcome to ask again later.',
      'The Makora team',
    ].join('\n\n'),
  );
  return row;
}

export const CreatorAccessService = {
  status, check, redeem, createRequest,
  listCodes, createCode, bulkCodes, sendCode, updateCode, listRedemptions, listRequests, approve, decline,
};
