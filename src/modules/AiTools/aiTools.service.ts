import httpStatus from 'http-status';
import AppError, { codedError } from '../../errors/AppError';
import { monthCostMicros, runAi, RunAiResult, startOfDay } from '../../lib/ai/ai.service';
import { buildPolicyText } from '../../lib/ai/policy';
import { aiModels } from '../../lib/ai/provider';
import { redact } from '../../lib/ai/redact';
import { logger } from '../../lib/logger';
import { Page, str } from '../../lib/pagination';
import { prisma } from '../../lib/prisma';
import { ruleNumber } from '../../lib/ruleNumber';
import { reportOf } from '../Booking/booking.disputeInfo';
import { goalsOf } from '../Offer/offer.goals';

/**
 * Admin AI tools (ADR-0017). Every tool only returns text for a person to read; nothing here
 * changes money, bans, approvals or statuses. Only the report urgency label is saved, as advice.
 */

const ADMIN_RULES = `You help the single person who runs Makora, a marketplace where clients book local content creators.
You only draft and summarise; a person decides everything. Never recommend refunds, payouts, bans, strikes or approvals as decided facts; you may list points to check.
Use only the data given. Do not invent facts. Private details in the data are replaced by tags like [email], [phone], [address]; never guess them.
Write about people by their name or role ("the client", "the creator"), never as "he" or "she".
Write in plain, short English.`;

const noResult = () => codedError(httpStatus.BAD_GATEWAY, 'The AI could not give an answer this time. Try again or write it yourself.', 'AI_NO_RESULT');

function need(ai: RunAiResult): Record<string, unknown> {
  if (!ai.ok || !ai.json || typeof ai.json !== 'object') throw noResult();
  return ai.json as Record<string, unknown>;
}
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);

const SUMMARY_SCHEMA = {
  type: 'object',
  properties: { summary: { type: 'string' }, highlights: { type: 'array', items: { type: 'string' } }, concerns: { type: 'array', items: { type: 'string' } } },
  required: ['summary', 'highlights', 'concerns'],
  additionalProperties: false,
};
const DISPUTE_SCHEMA = {
  type: 'object',
  properties: {
    summary: { type: 'string' },
    timeline: { type: 'array', items: { type: 'object', properties: { at: { type: 'string' }, event: { type: 'string' } }, required: ['at', 'event'], additionalProperties: false } },
  },
  required: ['summary', 'timeline'],
  additionalProperties: false,
};
const URGENCY_SCHEMA = {
  type: 'object',
  properties: { urgency: { type: 'string', enum: ['HIGH', 'MEDIUM', 'LOW'] }, reason: { type: 'string' } },
  required: ['urgency', 'reason'],
  additionalProperties: false,
};

export const AiToolsService = {
  async ticketDraft(adminId: string, ticketId: string) {
    const t = await prisma.supportTicket.findUnique({ where: { id: ticketId }, include: { messages: { orderBy: { createdAt: 'asc' } } } });
    if (!t) throw new AppError(httpStatus.NOT_FOUND, 'Ticket not found');
    const thread = t.messages.map((m) => `${m.from === 'USER' ? 'User' : 'Makora support'} (${iso(m.createdAt)}): ${redact(m.body)}`).join('\n\n');
    const system = `${ADMIN_RULES}
Task: draft the next reply from Makora support to the user, following the policy below. Be warm and brief. Do not promise refunds, credit or exceptions; if one may apply, say the team is checking. Return only the reply text.

${await buildPolicyText()}`;
    const ai = await runAi({
      kind: 'ticket_draft', model: aiModels().smart, system, effort: 'medium', maxTokens: 800, userId: t.userId, actorId: adminId,
      messages: [{ role: 'user', content: `Ticket subject: ${redact(t.subject)}\nBooking linked: ${t.bookingId ? 'yes' : 'no'}\n\n${thread}` }],
    });
    if (!ai.ok || !ai.text.trim()) throw noResult();
    return { draft: ai.text.trim(), aiLogId: ai.aiLogId };
  },

  async creatorSummary(adminId: string, userId: string) {
    const u = await prisma.user.findUnique({
      where: { id: userId },
      select: {
        displayName: true, bio: true, homeCity: true, createdAt: true, violationCount: true, idStatus: true,
        creator: {
          select: {
            displayName: true, bio: true, city: true, skills: true, languages: true, gear: true, level: true, status: true,
            trusted: true, ratingSum: true, ratingCount: true, completedCount: true, cancelCount: true, uniqueClients: true, declineReason: true, createdAt: true,
            offers: { where: { kind: { not: 'CHAT' } }, select: { title: true, description: true, goals: true, format: true, mode: true, durationMin: true, priceCents: true, active: true } },
            genres: { where: { genre: { active: true } }, select: { genre: { select: { name: true, synonyms: true } } } },
            _count: { select: { portfolio: true } },
          },
        },
        reviewsReceived: { orderBy: { createdAt: 'desc' }, take: 10, select: { rating: true, chips: true, text: true, createdAt: true } },
        strikes: { select: { level: true, reason: true, createdAt: true } },
        reportsAgainst: { orderBy: { createdAt: 'desc' }, take: 10, select: { reason: true, status: true, createdAt: true } },
      },
    });
    if (!u || !u.creator) throw new AppError(httpStatus.NOT_FOUND, 'Creator not found');
    const c = u.creator;
    const from = { skills: c.skills, genres: (c.genres ?? []).map((g) => g.genre) };
    // What clients find the creator under, by the same rule as the search.
    const goals = [...new Set(c.offers.filter((o) => o.active).flatMap((o) => goalsOf(o, from)))];
    const facts = {
      name: c.displayName, city: c.city ?? u.homeCity, joined: iso(u.createdAt), creatorSince: iso(c.createdAt),
      status: c.status, idCheck: u.idStatus, trusted: c.trusted, bio: redact(c.bio || u.bio), skills: c.skills, languages: c.languages,
      gear: c.gear, level: c.level, goals, portfolioItems: c._count.portfolio, lastDeclineReason: c.declineReason ? redact(c.declineReason) : null,
      offers: c.offers.map((o) => ({ title: redact(o.title), mode: o.mode, minutes: o.durationMin, price: `$${(o.priceCents / 100).toFixed(2)}`, active: o.active })),
      stats: { completed: c.completedCount, cancelled: c.cancelCount, uniqueClients: c.uniqueClients, rating: c.ratingCount ? +(c.ratingSum / c.ratingCount).toFixed(2) : null, ratings: c.ratingCount },
      recentReviews: u.reviewsReceived.map((r) => ({ rating: r.rating, chips: r.chips, text: r.text ? redact(r.text) : null, at: iso(r.createdAt) })),
      strikes: u.strikes.map((s) => ({ level: s.level, reason: redact(s.reason), at: iso(s.createdAt) })),
      contactBlockerHits: u.violationCount,
      recentReports: u.reportsAgainst.map((r) => ({ reason: r.reason, status: r.status, at: iso(r.createdAt) })),
    };
    const system = `${ADMIN_RULES}
Task: summarise this creator's application and profile for review. "summary": 2-4 sentences. "highlights": strengths worth noting. "concerns": things to check (missing items, low ratings, reports, strikes, contact-blocker hits). Use empty lists when there is nothing.`;
    const ai = await runAi({
      kind: 'creator_summary', model: aiModels().smart, system, effort: 'medium', jsonSchema: SUMMARY_SCHEMA, maxTokens: 1200, userId, actorId: adminId,
      messages: [{ role: 'user', content: JSON.stringify(facts) }],
    });
    const j = need(ai);
    if (typeof j.summary !== 'string') throw noResult();
    return { summary: j.summary, highlights: strings(j.highlights), concerns: strings(j.concerns), aiLogId: ai.aiLogId };
  },

  async disputeSummary(adminId: string, bookingId: string) {
    const b = await prisma.booking.findUnique({
      where: { id: bookingId },
      select: {
        status: true, startsAt: true, whereKind: true, platforms: true, vibes: true, brief: true, priceCents: true, currency: true,
        createdAt: true, acceptedAt: true, startedAt: true, deliveredAt: true, releasedAt: true, cancelledAt: true, cancelledBy: true, cancelTier: true,
        clientId: true, client: { select: { displayName: true, handle: true } }, creator: { select: { userId: true, displayName: true } },
        offerTitle: true, durationMin: true, format: true,
        offer: { select: { mode: true } },
        events: { orderBy: { at: 'asc' }, select: { from: true, to: true, actorId: true, at: true, meta: true } },
        messages: { orderBy: { createdAt: 'asc' }, take: 200, select: { senderId: true, body: true, system: true, blocked: true, createdAt: true } },
        deliveries: { orderBy: { createdAt: 'asc' }, select: { createdAt: true } },
        reviews: { select: { authorId: true, rating: true, text: true, createdAt: true } },
        reports: { select: { reporterId: true, reason: true, details: true, status: true, createdAt: true } },
      },
    });
    if (!b) throw new AppError(httpStatus.NOT_FOUND, 'Booking not found');
    const side = (id: string | null) => (id === b.clientId ? 'client' : id === b.creator.userId ? 'creator' : id ? 'Makora' : 'system');
    const report = reportOf(b.events);
    const facts = {
      people: { client: redact(b.client.displayName ?? b.client.handle), creator: redact(b.creator.displayName) },
      report: report && { at: iso(report.openedAt), by: side(report.actorId), reason: report.reason ? redact(report.reason) : null },
      status: b.status, offer: { title: redact(b.offerTitle), mode: b.offer.mode, minutes: b.durationMin, format: b.format },
      price: `$${(b.priceCents / 100).toFixed(2)} ${b.currency}`, startsAt: iso(b.startsAt), where: b.whereKind,
      platforms: b.platforms, vibes: b.vibes, brief: b.brief ? redact(b.brief) : null,
      times: { requested: iso(b.createdAt), accepted: iso(b.acceptedAt), started: iso(b.startedAt), delivered: iso(b.deliveredAt), released: iso(b.releasedAt), cancelled: iso(b.cancelledAt) },
      cancelledBy: b.cancelledBy, cancelTier: b.cancelTier,
      statusHistory: b.events.map((e) => ({ at: iso(e.at), from: e.from, to: e.to, by: side(e.actorId) })),
      deliveries: b.deliveries.map((d) => iso(d.createdAt)),
      messages: b.messages.map((m) => ({ at: iso(m.createdAt), from: m.system ? 'system' : side(m.senderId), text: m.blocked ? '[blocked by contact filter]' : redact(m.body) })),
      reviews: b.reviews.map((r) => ({ by: side(r.authorId), rating: r.rating, text: r.text ? redact(r.text) : null, at: iso(r.createdAt) })),
      reports: b.reports.map((r) => ({ by: side(r.reporterId), reason: r.reason, details: r.details ? redact(r.details) : null, status: r.status, at: iso(r.createdAt) })),
    };
    const system = `${ADMIN_RULES}
Task: summarise this booking dispute on one page. "report" is the problem as it was written when the dispute was opened; say what it claims. "summary": what happened and what each side says, 3-6 sentences, neutral; end with the open questions to check. "timeline": key moments in order, "at" as the ISO time from the data, "event" in a few words.`;
    const ai = await runAi({
      kind: 'dispute_summary', model: aiModels().smart, system, effort: 'medium', jsonSchema: DISPUTE_SCHEMA, maxTokens: 2000, userId: b.clientId, actorId: adminId,
      messages: [{ role: 'user', content: JSON.stringify(facts) }],
    });
    const j = need(ai);
    if (typeof j.summary !== 'string') throw noResult();
    const timeline = Array.isArray(j.timeline)
      ? j.timeline.filter((e): e is { at: string; event: string } => !!e && typeof e.at === 'string' && typeof e.event === 'string').map((e) => ({ at: e.at, event: e.event }))
      : [];
    return { summary: j.summary, timeline, aiLogId: ai.aiLogId };
  },

  /** Labels a new report HIGH, MEDIUM or LOW. Advice for sorting only; it never acts on the report. */
  async classifyReport(reportId: string): Promise<void> {
    const r = await prisma.report.findUnique({ where: { id: reportId }, select: { id: true, reason: true, details: true, reporterId: true, reviewId: true, bookingId: true } });
    if (!r) return;
    const system = `${ADMIN_RULES}
Task: rate how urgently a person should look at this user report. HIGH: physical safety, threats, harassment, minors, fraud or payment outside the app, or a booking happening soon. MEDIUM: no-shows, serious quality or conduct problems. LOW: everything else (taste, minor rudeness, review disputes). "reason": one short sentence.`;
    const ai = await runAi({
      kind: 'report_urgency', model: aiModels().fast, system, effort: 'low', jsonSchema: URGENCY_SCHEMA, maxTokens: 200, userId: r.reporterId,
      messages: [{ role: 'user', content: JSON.stringify({ reason: r.reason, details: r.details ? redact(r.details) : null, about: r.reviewId ? 'review' : 'person', linkedToBooking: !!r.bookingId }) }],
    });
    const j = need(ai);
    const urgency = j.urgency === 'HIGH' || j.urgency === 'MEDIUM' || j.urgency === 'LOW' ? j.urgency : null;
    if (!urgency) return;
    await prisma.report.update({ where: { id: r.id }, data: { aiUrgency: urgency, aiUrgencyReason: typeof j.reason === 'string' ? j.reason.slice(0, 300) : null } });
  },

  // ----- logs (ADMIN only) -----
  async listLogs(p: Page, q: Record<string, unknown>) {
    const where = { ...(str(q.kind) ? { kind: str(q.kind) } : {}), ...(str(q.userId) ? { userId: str(q.userId) } : {}) };
    const [rows, total] = await Promise.all([
      prisma.aiLog.findMany({
        where, skip: p.skip, take: p.limit, orderBy: { createdAt: 'desc' },
        select: { id: true, kind: true, userId: true, model: true, inputTokens: true, outputTokens: true, costMicros: true, createdAt: true },
      }),
      prisma.aiLog.count({ where }),
    ]);
    return { rows, total };
  },

  async logDetail(id: string) {
    const log = await prisma.aiLog.findUnique({ where: { id } });
    if (!log) throw new AppError(httpStatus.NOT_FOUND, 'AI log not found');
    return log;
  },

  async usage() {
    const [month, budget, today] = await Promise.all([
      monthCostMicros(),
      ruleNumber('AI_MONTHLY_BUDGET_CENTS'),
      prisma.aiLog.count({ where: { createdAt: { gte: startOfDay() } } }),
    ]);
    return { monthCostMicros: month, monthBudgetCents: budget, todayRequests: today };
  },
};

/** Fire and forget from report creation: never blocks or fails the report. */
export function classifyReportLater(reportId: string): void {
  setImmediate(() => {
    AiToolsService.classifyReport(reportId).catch((err) => {
      const code = err instanceof AppError ? err.code : undefined;
      if (code !== 'AI_UNAVAILABLE') logger.warn({ err, reportId }, 'report urgency failed');
    });
  });
}
