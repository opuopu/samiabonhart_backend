import httpStatus from 'http-status';
import AppError, { codedError } from '../../errors/AppError';
import { BUSINESS_RULE_DEFAULTS } from '../../lib/businessRuleKeys';
import { clearBusinessRuleCache, getBusinessRule } from '../../lib/businessRules';
import { Page, str } from '../../lib/pagination';
import { prisma } from '../../lib/prisma';
import { rejectedMeetups } from '../Meetup/meetup.hosting';
import { issueStrike, Level } from '../Strike/strike.service';
import { refreshTrusted } from '../Trusted/trusted.service';
import { WITH_FILES, withFiles } from '../Attachment/attachment.out';
import { withAudit } from './admin.audit';
import { auditNames } from './admin.auditNames';
import { cityCounts, cityKey, plusNow } from './admin.gaps';
import { WHOLE_POINT } from './admin.validation';
import { assertEarningsGoalRule, isEarningsGoalRule } from './admin.earningsRules';
import { assertBusinessRule } from './admin.ruleChecks';
import { assertStudioRule, isStudioRule } from './admin.studioRules';
import { eventStatus, seatCounts, workshopStatusWhere } from './admin.events';
import { tell } from '../../lib/tell';
import { TRANSITIONS } from '../Booking/booking.constant';
import { isDailyConfigured } from '../Booking/booking.daily';
import { deliveryInfo } from '../Booking/booking.delivery';
import { cancelReasonText } from '../Booking/booking.cancelReason';
import { eventsWithNames, partialRefundCentsOf } from '../Booking/booking.disputeInfo';
import { deliveriesOut } from '../Booking/booking.files';
import { changeRequestsOf, noDeliveryRefundOf, reviewInfo } from '../Booking/booking.service';
import { GENRE_LINKS_SELECT, tagsOf } from '../Genre/genre.links';
import { COMP_PRODUCT } from '../CreatorAccess/creatorAccess.constant';
import { afterApproval, approvalData } from '../CreatorProfile/creatorApproval';
import { assertCanOpen, waitingPerCity } from '../SignupArea/signupArea.admin';
import { announceOpening, creatorsPerCity, openingAudience, TAudience } from '../SignupArea/market.admin';
import { recalcMarkets } from '../SignupArea/market.service';
import { SIGNUP_AREA_RULE } from '../SignupArea/signupArea.constant';
import { admitMembers, isAreaLimited } from '../SignupArea/signupArea.service';
import { splitOldPromos } from '../Payment/payment.promo';
import { assertCreatorReady, portfolioMin, readinessOf } from '../CreatorSetup/creatorSetup.readiness';

type Q = Record<string, unknown>;
type TCityInput = { active?: boolean; currency?: string; units?: string; lat?: number; lng?: number; signupOpen?: boolean; signupRadiusMi?: number; label?: string | null; region?: string | null };
const DEFAULT_RADIUS_MI = 50; // same as the schema
const queuedOf = (a: TAudience | null) => ({ clients: a?.clients.length ?? 0, creators: a?.creators.length ?? 0 });
const range = (q: Q, field: string) => {
  const from = str(q.from);
  const to = str(q.to);
  return from || to ? { [field]: { ...(from ? { gte: new Date(from) } : {}), ...(to ? { lte: new Date(to) } : {}) } } : {};
};
const who = { select: { id: true, displayName: true, handle: true } };
const bookingWho = { client: who, creator: { select: { id: true, user: who } } };
/** What a rule is for. Ours comes first: the saved text of some was replaced by an admin's reason for a change. */
const withRuleNote = <T extends { key: string; note: string | null }>(r: T): T => ({ ...r, note: BUSINESS_RULE_DEFAULTS[r.key]?.note ?? r.note });

/** Search in bookings: the start of the booking number, or a name or handle of the client or the creator. */
function bookingText(q: unknown) {
  const text = str(q)?.trim().slice(0, 100);
  if (!text) return {};
  const has = { contains: text.replace(/^@/, ''), mode: 'insensitive' as const };
  const person = { OR: [{ displayName: has }, { handle: has }] };
  const number = text.replace(/^#/, '').toLowerCase();
  return {
    OR: [
      { client: person }, { creator: { OR: [{ displayName: has }, { user: person }] } },
      ...(/^[0-9a-f-]{4,36}$/.test(number) ? [{ id: { startsWith: number } }] : []),
    ],
  };
}
const checkInMaxAttempts = async () => Number(await getBusinessRule<number>('CHECKIN_MAX_ATTEMPTS').catch(() => 3));
const paged = async <T>(p: Page, rows: Promise<T[]>, total: Promise<number>) => ({
  rows: await rows,
  total: await total,
});

/**
 * Money moves on disputes live in the Booking module, which calls setDisputeExecutor() at start-up
 * (src/modules/Booking/booking.dispute.ts). Without it, resolving a dispute returns 501.
 */
export type DisputeResolution = { resolution: 'REFUND' | 'RELEASE' | 'SPLIT'; clientCents?: number; note?: string };
type DisputeExecutor = (bookingId: string, r: DisputeResolution, adminId: string) => Promise<void>;
let disputeExecutor: DisputeExecutor | null = null;
export const setDisputeExecutor = (fn: DisputeExecutor | null) => {
  disputeExecutor = fn;
};

const notInReview = () => new AppError(httpStatus.CONFLICT, 'This profile is not waiting for review');

export const AdminService = {
  // ----- overview -----
  async overview() {
    const [users, creators, bookings, disputed, openReports, pendingCreators, pendingMeetups, gmv, flaggedMedia, accessRequests] = await Promise.all([
      prisma.user.count({ where: { deletedAt: null } }),
      prisma.creatorProfile.count({ where: { status: 'APPROVED' } }),
      prisma.booking.count(),
      prisma.booking.count({ where: { status: 'DISPUTED' } }),
      prisma.report.count({ where: { status: 'OPEN' } }),
      prisma.creatorProfile.count({ where: { status: 'PENDING' } }),
      rejectedMeetups().then((no) => prisma.meetup.count({ where: { approved: false, cancelledAt: null, id: { notIn: [...no.keys()] } } })),
      prisma.booking.aggregate({ where: { status: 'RELEASED' }, _sum: { priceCents: true, platformFeeCents: true } }),
      prisma.moderationItem.count({ where: { status: 'FLAGGED' } }),
      prisma.creatorAccessRequest.count({ where: { status: 'PENDING' } }),
    ]);
    return {
      users, activeCreators: creators, bookings, disputedBookings: disputed, openReports, pendingCreators, pendingMeetups,
      gmvCents: gmv._sum.priceCents ?? 0,
      platformFeeCents: gmv._sum.platformFeeCents ?? 0,
      flaggedMedia,
      accessRequests,
    };
  },

  // ----- users -----
  listUsers(p: Page, q: Q) {
    const s = str(q.q);
    const where = {
      ...(str(q.role) ? { role: str(q.role) as never } : {}),
      ...(str(q.idStatus) ? { idStatus: str(q.idStatus) as never } : {}),
      ...(q.state === 'active' ? { deletedAt: null, suspendedAt: null } : q.state === 'suspended' ? { deletedAt: null, suspendedAt: { not: null } } : q.state === 'closed' ? { deletedAt: { not: null } } : {}),
      ...(s ? { OR: [{ email: { contains: s, mode: 'insensitive' as const } }, { handle: { contains: s, mode: 'insensitive' as const } }, { displayName: { contains: s, mode: 'insensitive' as const } }] } : {}),
    };
    return paged(p,
      prisma.user.findMany({ where, skip: p.skip, take: p.limit, orderBy: { createdAt: 'desc' },
        select: { id: true, email: true, handle: true, displayName: true, role: true, idStatus: true, blueCheck: true, violationCount: true, deletedAt: true, suspendedAt: true, createdAt: true } }),
      prisma.user.count({ where }));
  },

  async userDetail(id: string) {
    const user = await prisma.user.findUnique({
      where: { id },
      select: {
        id: true, email: true, handle: true, displayName: true, role: true, idStatus: true, blueCheck: true,
        violationCount: true, deletedAt: true, suspendedAt: true, suspendedReason: true, createdAt: true, homeCity: true, signupSource: true,
        creator: true,
        idVerifications: { orderBy: { createdAt: 'desc' }, take: 5 },
        subscriptions: { orderBy: { createdAt: 'desc' }, take: 5 },
        strikes: { orderBy: { createdAt: 'desc' } },
        clientBookings: { orderBy: { createdAt: 'desc' }, take: 20 },
      },
    });
    if (!user) throw new AppError(httpStatus.NOT_FOUND, 'User not found');
    const plusActive = user.subscriptions.some((s) => ['TRIAL', 'ACTIVE', 'GRACE'].includes(s.status));
    return { ...user, plusActive, ...(await plusNow(id)) };
  },

  async addStrike(adminId: string, userId: string, reason: string, level?: Level) {
    const u = await prisma.user.findUnique({ where: { id: userId }, select: { id: true } });
    if (!u) throw new AppError(httpStatus.NOT_FOUND, 'User not found');
    return withAudit(adminId, 'STRIKE_ISSUED', `user:${userId}`, { reason, level }, () => issueStrike(userId, reason, level));
  },

  // ----- verification queue -----
  async listVerifications(p: Page) {
    // Only profiles that were submitted and wait for a decision (ADR-0025).
    const where = { status: 'PENDING' as const };
    const today = new Date();
    today.setUTCHours(0, 0, 0, 0);
    const [rows, total, autoApprovedToday] = await Promise.all([
      // Agency-code creators first (AGENCY sorts before PERSONAL; no code sorts last), then oldest first.
      prisma.creatorProfile.findMany({ where, skip: p.skip, take: p.limit,
        orderBy: [{ user: { creatorAccessRedemption: { code: { kind: 'asc' } } } }, { updatedAt: 'asc' }],
        include: { user: { select: { id: true, email: true, handle: true, displayName: true, avatarUrl: true, idStatus: true, blueCheck: true,
          idVerifications: { orderBy: { createdAt: 'desc' }, take: 1 },
          creatorAccessRedemption: { select: { code: { select: { kind: true, agencyName: true } } } } } }, portfolio: { orderBy: { sort: 'asc' } },
          genres: GENRE_LINKS_SELECT,
          // Prices for the review panel.
          offers: { where: { active: true, kind: { not: 'CHAT' } }, orderBy: { priceCents: 'asc' }, select: { id: true, title: true, mode: true, durationMin: true, priceCents: true, currency: true } } } }),
      prisma.creatorProfile.count({ where }),
      prisma.auditLog.count({ where: { action: 'CREATOR_AUTO_APPROVED', at: { gte: today } } }),
    ]);
    const min = await portfolioMin();
    return {
      rows: rows.map((r) => {
        const code = r.user.creatorAccessRedemption?.code;
        const readiness = readinessOf({
          avatarUrl: r.user.avatarUrl, bio: r.bio, portfolioCount: r.portfolio?.length ?? 0,
          user: r.user, payoutReady: r.payoutReady,
        }, min);
        return { ...r, genres: tagsOf(r.genres), agency: code?.kind === 'AGENCY', agencyName: code?.kind === 'AGENCY' ? code.agencyName ?? null : null, readiness, cityOpen: r.marketOpen, samples: r.portfolio?.length ?? 0 };
      }),
      total,
      autoApprovedToday,
    };
  },

  async decideVerification(adminId: string, creatorId: string, decision: 'APPROVE' | 'REJECT', reason?: string) {
    const c = await prisma.creatorProfile.findUnique({
      where: { id: creatorId },
      include: { user: { select: { creatorAccessRedemption: { select: { code: { select: { kind: true } } } } } } },
    });
    if (!c) throw new AppError(httpStatus.NOT_FOUND, 'Creator not found');
    if (c.status !== 'PENDING') throw notInReview();
    // Same bar as submit: photo, portfolio, ID and payout (ADR-0014).
    if (decision === 'APPROVE') await assertCreatorReady(c.userId);
    const agency = c.user.creatorAccessRedemption?.code.kind === 'AGENCY';
    const data = decision === 'APPROVE'
      ? approvalData(c, agency)
      : { status: 'REJECTED' as const, declineReason: reason ?? null, declinedAt: new Date() };
    const out = await withAudit(adminId, `CREATOR_${decision}`, `creator:${creatorId}`, { reason, featured: 'featured' in data }, async (tx) => {
      // Checked again in the write, so two admins cannot both decide.
      const moved = await tx.creatorProfile.updateMany({ where: { id: creatorId, status: 'PENDING' }, data });
      if (moved.count === 0) throw notInReview();
      return tx.creatorProfile.findUnique({ where: { id: creatorId } });
    });
    if (decision === 'APPROVE') {
      await afterApproval(c);
    } else {
      await refreshTrusted(creatorId);
      tell(c.userId, 'access.creator_declined', { creatorId, reason: reason ?? null }, 'About your creator profile',
        `Your creator profile was not approved this time.${reason ? ` Reason: ${reason}` : ''} You can submit it again later.`);
    }
    return out;
  },

  /**
   * "Ask for more": back to DRAFT with the reason. Not a decline, so there is no wait before they submit again.
   * The kept reason sends that next submit to the review queue, also with a code or with auto-approve on.
   */
  async askForMore(adminId: string, creatorId: string, text: string) {
    const reason = text.trim();
    const c = await prisma.creatorProfile.findUnique({ where: { id: creatorId }, select: { userId: true } });
    if (!c) throw new AppError(httpStatus.NOT_FOUND, 'Creator not found');
    const out = await withAudit(adminId, 'CREATOR_ASK_MORE', `creator:${creatorId}`, { reason }, async (tx) => {
      const moved = await tx.creatorProfile.updateMany({ where: { id: creatorId, status: 'PENDING' }, data: { status: 'DRAFT', declineReason: reason } });
      if (moved.count === 0) throw notInReview();
      return tx.creatorProfile.findUnique({ where: { id: creatorId } });
    });
    tell(c.userId, 'access.creator_ask_more', { creatorId, reason }, 'One more thing for your creator profile',
      `We looked at your creator profile and need a little more: ${reason} Update your profile and submit it again when you are ready.`);
    return out;
  },

  /** Admin sets or clears Featured on any creator (ADR-0013). */
  async setFeatured(adminId: string, creatorId: string, featured: boolean) {
    const c = await prisma.creatorProfile.findUnique({ where: { id: creatorId }, select: { id: true } });
    if (!c) throw new AppError(httpStatus.NOT_FOUND, 'Creator not found');
    return withAudit(adminId, 'CREATOR_FEATURE', `creator:${creatorId}`, { featured }, (tx) =>
      tx.creatorProfile.update({ where: { id: creatorId }, data: { featured, featuredAt: featured ? new Date() : null } }));
  },

  /** Free Plus (COMP) for any user. Reuses an admin-granted COMP row if there is one. */
  async grantPlus(adminId: string, userId: string, days: number) {
    const u = await prisma.user.findUnique({ where: { id: userId }, select: { id: true } });
    if (!u) throw new AppError(httpStatus.NOT_FOUND, 'User not found');
    const periodEnd = new Date(Date.now() + days * 24 * 60 * 60 * 1000);
    return withAudit(adminId, 'PLUS_GRANT', `user:${userId}`, { days }, async (tx) => {
      const data = { status: 'ACTIVE' as const, period: 'ANNUAL' as const, product: COMP_PRODUCT, trial: false, periodEnd, grantedById: adminId, reminderAt: null, endedAt: null, endedToldAt: null };
      const had = await tx.subscription.findFirst({ where: { userId, store: 'COMP', grantedById: { not: null } }, orderBy: { createdAt: 'desc' } });
      return had
        ? tx.subscription.update({ where: { id: had.id }, data })
        : tx.subscription.create({ data: { userId, store: 'COMP', ...data } });
    });
  },

  /** Ends free (COMP) Plus now. Paid plans are never touched (ADR-0021). */
  async revokePlus(adminId: string, userId: string) {
    const u = await prisma.user.findUnique({ where: { id: userId }, select: { id: true } });
    if (!u) throw new AppError(httpStatus.NOT_FOUND, 'User not found');
    const now = new Date();
    await withAudit(adminId, 'PLUS_REVOKE', `user:${userId}`, undefined, async (tx) => {
      const ended = await tx.subscription.updateMany({
        where: { userId, store: 'COMP', status: { in: ['TRIAL', 'ACTIVE', 'GRACE'] }, OR: [{ periodEnd: null }, { periodEnd: { gt: now } }] },
        data: { status: 'EXPIRED', periodEnd: now },
      });
      if (ended.count === 0) throw codedError(httpStatus.CONFLICT, 'This user has no free Plus.', 'NO_COMP_PLUS');
    });
    return { userId, ...(await plusNow(userId)) };
  },

  // ----- bookings and disputes -----
  listBookings(p: Page, q: Q) {
    const where = {
      ...(str(q.status) ? { status: str(q.status) as never } : {}),
      ...(str(q.clientId) ? { clientId: str(q.clientId) } : {}),
      ...(str(q.creatorId) ? { creatorId: str(q.creatorId) } : {}),
      ...bookingText(q.q),
      ...range(q, 'createdAt'),
    };
    return paged(p, prisma.booking.findMany({ where, skip: p.skip, take: p.limit, orderBy: { createdAt: 'desc' }, include: bookingWho }).then((rows) => rows.map((b) => ({ ...b, cancelReason: cancelReasonText(b.cancelReason) }))), prisma.booking.count({ where }));
  },

  /** `fullFiles`: this admin may decide disputes, so the delivered files open. */
  async bookingDetail(id: string, fullFiles = false) {
    const b = await prisma.booking.findUnique({
      where: { id },
      include: {
        ...bookingWho,
        events: { orderBy: { at: 'asc' } },
        messages: { orderBy: { createdAt: 'asc' }, include: { sender: who, ...WITH_FILES } },
        deliveries: { orderBy: { createdAt: 'asc' }, omit: { previewKey: true, previewAttempts: true, previewRetryAt: true } },
        ledger: true, reviews: true, reports: { include: WITH_FILES },
      },
    });
    if (!b) throw new AppError(httpStatus.NOT_FOUND, 'Booking not found');
    // ADM-04: check-in facts for disputes (on the way, code tries, lock, start).
    const onTheWay = b.events.find((e) => e.to === 'ON_THE_WAY');
    const checkIn = {
      onTheWayAt: onTheWay?.at ?? null,
      startedAt: b.startedAt,
      codeAttempts: b.codeAttempts,
      maxAttempts: await checkInMaxAttempts(),
      lockedAt: b.checkInLockedAt,
    };
    // Card and credit the client paid. The part Makora paid is referralDiscountCents (ADR-0021) or promoDiscountCents.
    const [money] = await splitOldPromos(prisma, [b]);
    const promoDiscountCents = money.filter((e) => e.kind === 'PROMO_DISCOUNT').reduce((n, e) => n + e.amountCents, 0);
    const paidByClientCents = money.filter((e) => e.kind === 'CHARGE' || e.kind === 'CREDIT_SPEND').reduce((n, e) => n + e.amountCents, 0);
    return {
      ...b, cancelReason: cancelReasonText(b.cancelReason), ...(await eventsWithNames(b.events)), ...(await reviewInfo(b)), ...(await deliveryInfo(b)),
      deliveries: await deliveriesOut(b.deliveries ?? [], fullFiles),
      messages: await Promise.all((b.messages ?? []).map(withFiles)), reports: await Promise.all((b.reports ?? []).map(withFiles)),
      noDeliveryRefund: await noDeliveryRefundOf(b), partialRefundCents: await partialRefundCentsOf(b), changeRequests: await changeRequestsOf(id), checkIn, paidByClientCents, promoDiscountCents,
    };
  },

  /** Clears a check-in lock so the creator can try the same code again. Only while the session can still start. */
  async unlockCheckIn(adminId: string, id: string) {
    const b = await prisma.booking.findUnique({ where: { id }, select: { status: true, codeAttempts: true, checkInLockedAt: true } });
    if (!b) throw new AppError(httpStatus.NOT_FOUND, 'Booking not found');
    if (!TRANSITIONS[b.status].includes('STARTED')) throw new AppError(httpStatus.CONFLICT, 'This session can no longer be checked in');
    if (!b.checkInLockedAt && b.codeAttempts < (await checkInMaxAttempts())) throw new AppError(httpStatus.CONFLICT, 'Check-in is not locked');
    return withAudit(adminId, 'CHECKIN_UNLOCK', `booking:${id}`, { codeAttempts: b.codeAttempts, lockedAt: b.checkInLockedAt }, async (tx) => {
      const done = await tx.booking.updateMany({
        where: { id, status: b.status, codeAttempts: b.codeAttempts, checkInLockedAt: b.checkInLockedAt },
        data: { codeAttempts: 0, checkInLockedAt: null },
      });
      if (done.count !== 1) throw new AppError(httpStatus.CONFLICT, 'Booking changed, try again');
      return { id, codeAttempts: 0, lockedAt: null };
    });
  },

  listDisputes(p: Page) {
    return AdminService.listBookings(p, { status: 'DISPUTED' });
  },

  async resolveDispute(adminId: string, bookingId: string, r: DisputeResolution) {
    const b = await prisma.booking.findUnique({ where: { id: bookingId } });
    if (!b) throw new AppError(httpStatus.NOT_FOUND, 'Booking not found');
    if (b.status !== 'DISPUTED') throw new AppError(httpStatus.BAD_REQUEST, 'Booking is not disputed');
    if (r.resolution === 'SPLIT' && (r.clientCents == null || r.clientCents < 0 || r.clientCents > b.priceCents)) {
      throw new AppError(httpStatus.BAD_REQUEST, 'clientCents must be between 0 and the booking price');
    }
    if (!disputeExecutor) throw new AppError(httpStatus.NOT_IMPLEMENTED, 'Payment module is not available yet');
    // The money move calls Stripe and runs its own transaction, so it runs first; the audit row follows.
    await disputeExecutor(bookingId, r, adminId);
    return withAudit(adminId, `DISPUTE_${r.resolution}`, `booking:${bookingId}`, { ...r }, async () => ({
      bookingId,
      resolution: r.resolution,
    }));
  },

  // ----- reports and strikes -----
  async listReports(p: Page, q: Q) {
    const where = { ...(str(q.status) ? { status: str(q.status) as never } : {}), ...(str(q.reason) ? { reason: str(q.reason) } : {}), ...range(q, 'createdAt') };
    // sort=urgency: AI label first (HIGH, MEDIUM, LOW, then unlabelled), oldest first inside each.
    const orderBy = str(q.sort) === 'urgency'
      ? [{ aiUrgency: { sort: 'asc' as const, nulls: 'last' as const } }, { createdAt: 'asc' as const }]
      : [{ createdAt: 'asc' as const }];
    const { rows, total } = await paged(p, prisma.report.findMany({ where, skip: p.skip, take: p.limit, orderBy, include: { ...WITH_FILES, reporter: who, target: who, review: { select: { id: true, rating: true, text: true, reply: true, authorId: true, subjectId: true } } } }), prisma.report.count({ where }));
    return { rows: await Promise.all(rows.map(withFiles)), total };
  },

  async updateReport(adminId: string, id: string, status: 'REVIEWING' | 'ACTIONED' | 'DISMISSED', strikeReason?: string) {
    const r = await prisma.report.findUnique({ where: { id } });
    if (!r) throw new AppError(httpStatus.NOT_FOUND, 'Report not found');
    if (strikeReason && !r.targetUserId) throw new AppError(httpStatus.BAD_REQUEST, 'Report has no target user');
    return withAudit(adminId, `REPORT_${status}`, `report:${id}`, { strikeReason }, async (tx) => {
      const updated = await tx.report.update({ where: { id }, data: { status } });
      if (status === 'ACTIONED' && strikeReason && r.targetUserId) await issueStrike(r.targetUserId, strikeReason);
      return updated;
    });
  },

  listStrikes(p: Page, q: Q) {
    const where = { ...(str(q.userId) ? { userId: str(q.userId) } : {}), ...(str(q.level) ? { level: str(q.level) as never } : {}) };
    return paged(p, prisma.strike.findMany({ where, skip: p.skip, take: p.limit, orderBy: { createdAt: 'desc' }, include: { user: who } }), prisma.strike.count({ where }));
  },

  // ----- meetups -----
  async listMeetups(p: Page, q: Q) {
    // state=WAITING|NOT_APPROVED|APPROVED. approved=false is the waiting list too. A cancelled meetup waits for nothing.
    const state = str(q.state) ?? (q.approved === undefined ? undefined : q.approved === 'true' ? 'APPROVED' : 'WAITING');
    const no = await rejectedMeetups();
    const open = { approved: false, cancelledAt: null };
    const where = state === 'APPROVED' ? { approved: true }
      : state === 'WAITING' ? { ...open, id: { notIn: [...no.keys()] } }
        : state === 'NOT_APPROVED' ? { ...open, id: { in: [...no.keys()] } } : {};
    const { rows, total } = await paged(p, prisma.meetup.findMany({ where, skip: p.skip, take: p.limit, orderBy: { startsAt: 'asc' } }), prisma.meetup.count({ where }));
    const counts = await seatCounts('meetup', rows.map((m) => m.id));
    return { rows: rows.map((m) => ({ ...m, status: eventStatus(m), rejected: no.has(m.id), rejectReason: no.get(m.id) ?? null, ...counts(m.id) })), total };
  },

  // ----- workshops -----
  async listWorkshops(p: Page, q: Q) {
    const s = str(q.q);
    const status = str(q.status);
    const where = {
      ...(s ? { title: { contains: s, mode: 'insensitive' as const } } : {}),
      ...workshopStatusWhere(status),
    };
    const { rows, total } = await paged(p,
      prisma.workshop.findMany({
        where, skip: p.skip, take: p.limit,
        // Upcoming: next one first. Otherwise newest first.
        orderBy: [{ startsAt: status === 'upcoming' ? ('asc' as const) : ('desc' as const) }, { id: 'asc' as const }],
        select: { id: true, title: true, placeText: true, startsAt: true, durationMin: true, priceCents: true, seats: true, cancelledAt: true, createdAt: true, host: who },
      }),
      prisma.workshop.count({ where }));
    const counts = await seatCounts('workshop', rows.map((w) => w.id));
    return { rows: rows.map((w) => ({ ...w, status: eventStatus(w), ...counts(w.id) })), total };
  },

  // ----- payouts (read only) -----
  listPayouts(p: Page, q: Q) {
    const where = { kind: 'PAYOUT' as const, ...(str(q.status) ? { status: str(q.status) } : {}), ...(str(q.userId) ? { userId: str(q.userId) } : {}), ...range(q, 'createdAt') };
    return paged(p, prisma.ledgerEntry.findMany({ where, skip: p.skip, take: p.limit, orderBy: { createdAt: 'desc' }, include: { user: who } }), prisma.ledgerEntry.count({ where }));
  },

  // ----- promo codes -----
  listPromos: (p: Page) => paged(p, prisma.promoCode.findMany({ skip: p.skip, take: p.limit, orderBy: { code: 'asc' } }), prisma.promoCode.count()),
  createPromo: (adminId: string, d: { code: string; amountCents?: number; percent?: number; expiresAt?: Date; maxUses?: number }) =>
    withAudit(adminId, 'PROMO_CREATE', `promo:${d.code}`, { ...d }, (tx) => tx.promoCode.create({ data: { ...d, code: d.code.toUpperCase() } })),
  updatePromo: (adminId: string, id: string, d: { amountCents?: number | null; percent?: number | null; expiresAt?: Date | null; maxUses?: number | null }) =>
    withAudit(adminId, 'PROMO_UPDATE', `promo:${id}`, { ...d }, (tx) => tx.promoCode.update({ where: { id }, data: d })),
  deletePromo: (adminId: string, id: string) =>
    withAudit(adminId, 'PROMO_DELETE', `promo:${id}`, undefined, (tx) => tx.promoCode.delete({ where: { id } })),

  // ----- business rules -----
  listRules: async () => (await prisma.businessRule.findMany({ orderBy: { key: 'asc' } })).map(withRuleNote),
  /** `reason` only goes to the audit log; the description of the rule stays. */
  async setRule(adminId: string, key: string, value: unknown, reason?: string) {
    if (isEarningsGoalRule(key)) await assertEarningsGoalRule(key, value);
    if (isStudioRule(key)) assertStudioRule(key, value);
    if (key === 'REMOTE_SESSIONS_ENABLED' && typeof value !== 'boolean') throw new AppError(httpStatus.BAD_REQUEST, 'Remote sessions must be true or false');
    // Nobody should pay for a call that cannot happen (ADR-0023).
    if (key === 'REMOTE_SESSIONS_ENABLED' && value === true && !isDailyConfigured()) throw new AppError(httpStatus.CONFLICT, 'Add the Daily key on the server before switching this on');
    if (key === SIGNUP_AREA_RULE && typeof value !== 'boolean') throw new AppError(httpStatus.BAD_REQUEST, 'The sign-up limit must be true or false');
    if (key === 'CREATOR_AUTO_APPROVE' && typeof value !== 'boolean') throw new AppError(httpStatus.BAD_REQUEST, 'Auto-approve must be true or false');
    await assertBusinessRule(key, value);
    const limitStarts = key === SIGNUP_AREA_RULE && value === true && !(await isAreaLimited());
    const out = await withAudit(adminId, 'RULE_UPDATE', `rule:${key}`, { value, note: reason }, async (tx) => {
      if (limitStarts) await admitMembers(tx);
      const saved = await tx.businessRule.upsert({ where: { key }, create: { key, value: value as never, note: BUSINESS_RULE_DEFAULTS[key]?.note }, update: { value: value as never } });
      if (key === SIGNUP_AREA_RULE) await recalcMarkets(tx);
      return saved;
    });
    clearBusinessRuleCache();
    return withRuleNote(out);
  },

  // ----- cities -----
  /** Each city with creators and clients by city name (ADR-0021), and by distance the people waiting and its creators (ADR-0024, ADR-0025). */
  async listCities() {
    const [cities, counts] = await Promise.all([prisma.city.findMany({ orderBy: { name: 'asc' } }), cityCounts()]);
    const [waiting, creators] = await Promise.all([waitingPerCity(cities), creatorsPerCity(cities)]);
    return cities.map((c, i) => ({ ...c, ...(counts.get(cityKey(c.name)) ?? { creators: 0, clients: 0 }), waiting: waiting[i], ...creators[i] }));
  },
  /** Switching a city On tells the people waiting and the approved creators there, once per person. */
  async createCity(adminId: string, d: TCityInput & { name: string; country: string }) {
    assertCanOpen(d);
    // Found before the save: if this fails, the city is not On yet and the admin can try again.
    const audience = d.signupOpen
      ? await openingAudience({ name: d.name, label: d.label, lat: d.lat ?? null, lng: d.lng ?? null, signupRadiusMi: d.signupRadiusMi ?? DEFAULT_RADIUS_MI })
      : null;
    const queued = queuedOf(audience);
    const city = await withAudit(adminId, 'CITY_CREATE', `city:${d.name}`, { ...d, ...(audience ? { queued } : {}) }, async (tx) => {
      const saved = await tx.city.create({ data: d });
      await recalcMarkets(tx);
      return saved;
    });
    if (audience) announceOpening(city, audience);
    return { ...city, queued };
  },
  async updateCity(adminId: string, id: string, d: TCityInput & { name?: string; country?: string }) {
    const before = await prisma.city.findUnique({ where: { id } });
    if (!before) throw new AppError(httpStatus.NOT_FOUND, 'City not found');
    assertCanOpen(d, before);
    if (((d.lat ?? before.lat) == null) !== ((d.lng ?? before.lng) == null)) throw new AppError(httpStatus.BAD_REQUEST, WHOLE_POINT);
    const audience = d.signupOpen && !before.signupOpen
      ? await openingAudience({ name: d.name ?? before.name, label: d.label === undefined ? before.label : d.label, lat: d.lat ?? before.lat, lng: d.lng ?? before.lng, signupRadiusMi: d.signupRadiusMi ?? before.signupRadiusMi })
      : null;
    const queued = queuedOf(audience);
    const city = await withAudit(adminId, 'CITY_UPDATE', `city:${id}`, { ...d, ...(audience ? { queued } : {}) }, async (tx) => {
      const saved = await tx.city.update({ where: { id }, data: d });
      await recalcMarkets(tx, before.signupOpen && d.signupOpen === false);
      return saved;
    });
    if (audience) announceOpening(city, audience);
    return { ...city, queued };
  },

  // ----- creators who left (ADR-0015) -----
  async listLeftCreators(p: Page) {
    const where = { status: 'LEFT' as const };
    const [rows, total] = await Promise.all([
      prisma.creatorProfile.findMany({
        where, skip: p.skip, take: p.limit, orderBy: [{ leftAt: 'desc' }, { id: 'asc' }],
        select: { userId: true, displayName: true, leftAt: true, user: { select: { handle: true, deletedAt: true } } },
      }),
      prisma.creatorProfile.count({ where }),
    ]);
    return {
      rows: rows.map((r) => ({
        userId: r.userId,
        handle: r.user.handle,
        displayName: r.displayName,
        leftAt: r.leftAt,
        reason: r.user.deletedAt ? ('ACCOUNT_DELETED' as const) : ('LEFT' as const),
      })),
      total,
    };
  },

  // ----- audit log -----
  async listAudit(p: Page, q: Q) {
    const where = { ...(str(q.adminId) ? { adminId: str(q.adminId) } : {}), ...(str(q.action) ? { action: str(q.action) } : {}), ...range(q, 'at') };
    const { rows, total } = await paged(p,
      prisma.auditLog.findMany({ where, skip: p.skip, take: p.limit, orderBy: { at: 'desc' }, include: { admin: { select: { email: true } } } }),
      prisma.auditLog.count({ where }));
    const named = await auditNames(rows);
    return { rows: rows.map(({ admin, ...r }, i) => ({ ...r, adminEmail: admin?.email ?? null, ...named[i] })), total };
  },
};
