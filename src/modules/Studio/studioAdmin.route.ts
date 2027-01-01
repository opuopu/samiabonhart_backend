import express from 'express';
import httpStatus from 'http-status';
import { Prisma } from '../../../generated/prisma/client';
import { Page, pageMeta, parsePage, str } from '../../lib/pagination';
import { prisma } from '../../lib/prisma';
import { ruleBool } from '../../lib/ruleNumber';
import catchAsync from '../../utils/catchAsync';
import { respond } from '../../utils/respond';
import sendResponse from '../../utils/sendResponse';
import { paidWhere } from './studioInvoice.service';
import { COUNTED } from './studioPayment.service';

// Admin numbers for Makora Studio (ADR-0026). Counts and plan state only: never a client's details, a file or contract text.

const activePlan = (now: Date) => ({
  tier: 'STUDIO', status: { in: ['TRIAL', 'ACTIVE', 'GRACE'] }, OR: [{ periodEnd: null }, { periodEnd: { gt: now } }],
}) satisfies Prisma.SubscriptionWhereInput;

const people = async (where: Prisma.SubscriptionWhereInput) =>
  new Set((await prisma.subscription.findMany({ where, select: { userId: true }, distinct: ['userId'] })).map((s) => s.userId));

async function overview() {
  const now = new Date();
  const [enabled, active, trial, ever, clients, projects, invoicesSent, invoicesPaid, contractsSent, contractsSigned, files, paid, leads, newLeads] = await Promise.all([
    ruleBool('STUDIO_ENABLED'),
    people(activePlan(now)),
    people({ ...activePlan(now), trial: true }),
    people({ tier: 'STUDIO' }),
    prisma.studioClient.count({ where: { archivedAt: null } }),
    prisma.studioProject.count(),
    prisma.studioInvoice.count({ where: { sentAt: { not: null } } }),
    prisma.studioInvoice.count({ where: paidWhere() }),
    prisma.studioContract.count({ where: { sentAt: { not: null } } }),
    prisma.studioContract.count({ where: { status: 'SIGNED' } }),
    prisma.studioFile.count({ where: { status: 'READY', deletedAt: null } }),
    // Payments that were sent back by themselves are left out, as in the creators' earnings.
    prisma.studioPayment.aggregate({
      where: { AND: [COUNTED, { method: 'CARD', status: { not: 'DISPUTED' } }] }, _sum: { amountCents: true, refundedCents: true },
    }),
    prisma.agencyLead.count(),
    prisma.agencyLead.count({ where: { status: 'NEW' } }),
  ]);
  return {
    enabled,
    activeCreators: active.size,
    trialCreators: trial.size,
    endedCreators: [...ever].filter((id) => !active.has(id)).length,
    clients, projects, invoicesSent, invoicesPaid, contractsSent, contractsSigned, files,
    cardPaidCents: paid._sum.amountCents ?? 0,
    cardRefundedCents: paid._sum.refundedCents ?? 0,
    agencyLeads: leads,
    newAgencyLeads: newLeads,
  };
}

/** Everyone who has or had Studio. */
async function creators(p: Page, q?: string) {
  const now = new Date();
  const text = q?.trim().slice(0, 100);
  const has = { contains: text, mode: 'insensitive' as const };
  const where: Prisma.CreatorProfileWhereInput = {
    user: { subscriptions: { some: { tier: 'STUDIO' } } },
    ...(text ? { OR: [{ displayName: has }, { user: { handle: has } }] } : {}),
  };
  const [rows, total] = await Promise.all([
    prisma.creatorProfile.findMany({
      where,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      skip: p.skip,
      take: p.limit,
      select: {
        id: true, userId: true, displayName: true,
        user: {
          select: {
            handle: true,
            subscriptions: { where: { tier: 'STUDIO' }, orderBy: { createdAt: 'desc' }, select: { status: true, trial: true, periodEnd: true } },
          },
        },
      },
    }),
    prisma.creatorProfile.count({ where }),
  ]);
  return {
    total,
    rows: rows.map((c) => {
      const subs = c.user.subscriptions;
      const s = subs.find((x) => ['TRIAL', 'ACTIVE', 'GRACE'].includes(x.status) && (!x.periodEnd || x.periodEnd > now)) ?? subs[0];
      return { creatorId: c.id, userId: c.userId, displayName: c.displayName, handle: c.user.handle, status: s.status, trial: s.trial, periodEnd: s.periodEnd };
    }),
  };
}

/** Mounted at /admin/studio, after the Owner and Admin check. */
const router = express.Router();
router.get('/overview', catchAsync(async (_req, res) => respond(res, await overview(), 'Studio overview')));
router.get('/creators', catchAsync(async (req, res) => {
  const page = parsePage(req.query);
  const { rows, total } = await creators(page, str(req.query.q));
  sendResponse(res, { statusCode: httpStatus.OK, success: true, message: 'Studio creators', data: rows, meta: pageMeta(page, total) });
}));
export const StudioAdminRoutes = router;
