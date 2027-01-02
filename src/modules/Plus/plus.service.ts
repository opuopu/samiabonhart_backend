import httpStatus from 'http-status';
import type { Prisma, Subscription } from '../../../generated/prisma/client';
import AppError from '../../errors/AppError';
import { logger } from '../../lib/logger';
import { isActivePlan, isPlus, isStudio, pickPlan, studioGraceDays, studioReadOnlyAt } from '../../lib/plus';
import { prisma } from '../../lib/prisma';
import { ruleNumber } from '../../lib/ruleNumber';
import { onceForEvent } from '../../lib/webhookEvent';
import {
  ACTIVE_SUB_STATUSES,
  RC_DEFAULT_ENTITLEMENT,
  RC_NO_GRACE_REASONS,
  RC_REFUND_REASONS,
  RC_STORE_MAP,
  RC_STUDIO_ENTITLEMENT,
  tierFromProduct,
  TSubPeriod,
  TSubStatus,
  TSubStore,
} from './plus.constant';
import { NEW_PERIOD, problemMarks, problemOf, shownProblem, tellPlanProblem } from './plus.problem';
import { compReminderDays } from './plus.reminder';
import { checkRevenueCatAuth, RevenueCatClient, TRcSubscriber } from './plus.revenuecat';

export type TRcEvent = {
  id: string;
  type: string;
  app_user_id?: string;
  original_app_user_id?: string;
  aliases?: string[];
  product_id?: string;
  new_product_id?: string;
  period_type?: string;
  event_timestamp_ms?: number | null;
  purchased_at_ms?: number | null;
  expiration_at_ms?: number | null;
  grace_period_expiration_at_ms?: number | null;
  store?: string;
  cancel_reason?: string;
  expiration_reason?: string;
};

type TSubState = { status: TSubStatus; trial: boolean; periodEnd: Date | null; product: string };
type TExisting = { status: string; trial: boolean; periodEnd: Date | null; product: string } | null;

export function periodFromProduct(productId: string): TSubPeriod {
  if (/week/i.test(productId)) return 'WEEKLY';
  if (/(year|annual)/i.test(productId)) return 'ANNUAL';
  return 'MONTHLY';
}

/**
 * Trial marks for metrics (ADR-0016): a new trial sets trialStartedAt (and clears the reminder guard);
 * a trial that becomes a paid ACTIVE plan sets trialConvertedAt.
 */
export function trialMarks(existing: { trial: boolean } | null, next: { status: string; trial: boolean }, now = new Date()) {
  if (next.trial && !existing?.trial) return { trialStartedAt: now, trialConvertedAt: null, reminderAt: null };
  if (existing?.trial && !next.trial && next.status === 'ACTIVE') return { trialConvertedAt: now };
  return {};
}

const msToDate = (ms?: number | null) => (typeof ms === 'number' ? new Date(ms) : null);

/** Maps one RevenueCat event onto the subscription row. null = event not used. */
export function mapRevenueCatEvent(ev: TRcEvent, existing: TExisting, now = new Date()): TSubState | null {
  const product = ev.product_id ?? existing?.product ?? 'unknown';
  const isTrial = (ev.period_type ?? '').toUpperCase() === 'TRIAL';
  const expiresAt = msToDate(ev.expiration_at_ms);
  const activeStatus: TSubStatus = isTrial ? 'TRIAL' : 'ACTIVE';

  switch (ev.type) {
    case 'INITIAL_PURCHASE':
    case 'TRIAL': // a trial start arrives as INITIAL_PURCHASE with period_type TRIAL
    case 'RENEWAL':
    case 'UNCANCELLATION':
    case 'SUBSCRIPTION_EXTENDED':
      return { status: activeStatus, trial: isTrial, periodEnd: expiresAt, product };
    case 'PRODUCT_CHANGE': {
      // Only tells what the user chose. Another tier starts with the RENEWAL (Apple) or INITIAL_PURCHASE (Google) of its product.
      const to = ev.new_product_id ?? product;
      if (tierFromProduct(to) !== tierFromProduct(product)) return null;
      const keep =
        existing && ACTIVE_SUB_STATUSES.includes(existing.status as TSubStatus)
          ? (existing.status as TSubStatus)
          : activeStatus;
      return { status: keep, trial: keep === 'TRIAL', periodEnd: expiresAt ?? existing?.periodEnd ?? null, product: to };
    }
    case 'CANCELLATION':
      // Sent together with BILLING_ISSUE, which also knows the grace period.
      if (ev.cancel_reason === 'BILLING_ERROR') return null;
      // Refund: perks end now. Normal cancel: auto-renew off, perks stay until period end.
      if (ev.cancel_reason && RC_REFUND_REASONS.includes(ev.cancel_reason)) {
        return { status: 'CANCELLED', trial: false, periodEnd: expiresAt ?? now, product };
      }
      return {
        status: existing && ACTIVE_SUB_STATUSES.includes(existing.status as TSubStatus)
          ? (existing.status as TSubStatus)
          : activeStatus,
        trial: existing?.trial ?? isTrial,
        periodEnd: expiresAt ?? existing?.periodEnd ?? null,
        product,
      };
    case 'BILLING_ISSUE': {
      const grace = msToDate(ev.grace_period_expiration_at_ms);
      if (grace && grace > now) return { status: 'GRACE', trial: false, periodEnd: grace, product };
      return { status: 'PAYMENT_FAILED', trial: false, periodEnd: expiresAt, product };
    }
    case 'EXPIRATION':
      return { status: 'EXPIRED', trial: false, periodEnd: expiresAt ?? now, product };
    default:
      return null;
  }
}

type TGraceRow = { status: string; periodEnd: Date | null; graceFrom?: Date | null } | null;

/** The plan ended at `at`. Gives the day the days of grace count from, null = none. */
function graceAfterEnd(existing: TGraceRow, at: Date): Date | null {
  const known = existing?.graceFrom ?? null;
  if (existing?.status === 'CANCELLED') return null; // refunded
  // It had ended before: hearing of the same end again gives no new days, and a revoked plan stays without.
  if (existing?.status === 'EXPIRED' && (!known || !existing.periodEnd || at <= existing.periodEnd)) return known;
  // After a failed payment the store may name the end of its own grace. The paid period ended earlier.
  const failed = existing?.status === 'GRACE' || existing?.status === 'PAYMENT_FAILED';
  return failed && known && known < at ? known : at;
}

const PAID_EVENTS = ['INITIAL_PURCHASE', 'TRIAL', 'RENEWAL', 'UNCANCELLATION', 'SUBSCRIPTION_EXTENDED'];

/** End of the paid period after this event (Subscription.graceFrom). null = no days of grace: refunded or revoked. */
export function graceStart(ev: TRcEvent, existing: TGraceRow, next: TSubState, now = new Date()): Date | null {
  const at = msToDate(ev.expiration_at_ms) ?? next.periodEnd;
  if (PAID_EVENTS.includes(ev.type)) return at;
  if (next.status === 'CANCELLED' || existing?.status === 'CANCELLED' || RC_NO_GRACE_REASONS.includes(ev.expiration_reason ?? '')) return null;
  if (ev.type === 'EXPIRATION') return graceAfterEnd(existing, at && at < now ? at : now);
  const known = existing?.graceFrom ?? null;
  if (next.status === 'GRACE') return at && next.periodEnd && at < next.periodEnd ? at : (known ?? now);
  return existing?.status === 'GRACE' && known && (!at || known < at) ? known : at;
}

async function resolveUserId(ids: (string | undefined)[]): Promise<string | null> {
  const candidates = [...new Set(ids.filter((x): x is string => !!x && !x.startsWith('$RCAnonymousID')))];
  if (candidates.length === 0) return null;
  const user = await prisma.user.findFirst({ where: { id: { in: candidates } }, select: { id: true } });
  return user?.id ?? null;
}

type TWebhookResult = 'updated' | 'duplicate' | 'ignored';

/** RevenueCat webhook. Throws 401 on a bad Authorization header. Each event.id runs once (WebhookEvent). */
const handleWebhook = async (authHeader: string | undefined, body: unknown): Promise<TWebhookResult> => {
  if (!checkRevenueCatAuth(authHeader, process.env.REVENUECAT_WEBHOOK_AUTH)) {
    throw new AppError(httpStatus.UNAUTHORIZED, 'Invalid authorization');
  }
  const ev = (body as { event?: TRcEvent } | null)?.event;
  if (!ev?.id || !ev.type) throw new AppError(httpStatus.BAD_REQUEST, 'Invalid event');

  const out = await onceForEvent('revenuecat', ev.id, () => applyRevenueCatEvent(ev));
  return out.duplicate ? 'duplicate' : out.result;
};

type Tx = Prisma.TransactionClient;

/** One change of a user's store plans at a time: the events of an upgrade arrive together. */
const withPlans = <T>(userId: string, fn: (tx: Tx) => Promise<T>): Promise<T> =>
  prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`plans:${userId}`}))`;
    return fn(tx);
  });

/**
 * What a subscription row was last written from: when its store transaction was bought, and when the event was
 * made. Kept next to the handled events, so a late event can be told from a new one.
 */
type TMark = { purchase?: number; event?: number };
const MARK_PROVIDER = 'revenuecat-mark';
const markId = (subId: string, kind: keyof TMark) => `${subId}:${kind}`;

async function readMark(tx: Tx, subId: string): Promise<TMark> {
  const read = async (kind: keyof TMark) =>
    (await tx.webhookEvent.findFirst({ where: { provider: MARK_PROVIDER, id: markId(subId, kind) } }))?.receivedAt.getTime();
  return { purchase: await read('purchase'), event: await read('event') };
}

async function saveMark(tx: Tx, subId: string, mark: TMark) {
  for (const kind of ['purchase', 'event'] as const) {
    const at = mark[kind];
    if (at === undefined) continue;
    const key = { provider: MARK_PROVIDER, id: markId(subId, kind) };
    await tx.webhookEvent.deleteMany({ where: key });
    await tx.webhookEvent.create({ data: { ...key, receivedAt: new Date(at) } });
  }
}

const before = (a: number | undefined, b: number | undefined) => a !== undefined && b !== undefined && a < b;

/** About an older purchase than the row, or about the same one but made earlier. */
const isLate = (ev: TMark, row: TMark) => before(ev.purchase, row.purchase) || (!before(row.purchase, ev.purchase) && before(ev.event, row.event));

/** The other tier took over at `at`. A period that ends earlier keeps its own end. */
async function endReplaced(tx: Tx, row: Subscription, at: Date, by: { status: TSubStatus; trial: boolean }, now: Date) {
  const end = row.periodEnd && row.periodEnd < at ? row.periodEnd : at;
  const over = end <= now;
  const paid = row.graceFrom && row.graceFrom > end ? end : row.graceFrom;
  await tx.subscription.update({
    where: { id: row.id },
    data: {
      periodEnd: end,
      graceFrom: paid,
      ...(over ? { status: 'EXPIRED', trial: false } : {}),
      // A trial that goes on as a paid plan of the other tier counts as converted.
      ...(row.trial && !by.trial && by.status === 'ACTIVE' ? { trialConvertedAt: now } : {}),
    },
  });
}

const START_EVENTS = ['INITIAL_PURCHASE', 'TRIAL', 'RENEWAL'];
/** Events that come with a new paid period. Switching renewal on again is not one. */
const PERIOD_EVENTS = [...START_EVENTS, 'SUBSCRIPTION_EXTENDED'];
const isEnd = (ev: TRcEvent) => ev.type === 'EXPIRATION' || (ev.type === 'CANCELLATION' && RC_REFUND_REASONS.includes(ev.cancel_reason ?? ''));

/**
 * Plus and Studio have one row each per store, so an event only ever changes the plan it is about. Both are in one
 * subscription group: the newest purchase counts and ends the other one.
 */
const applyRevenueCatEvent = async (ev: TRcEvent): Promise<TWebhookResult> => {
  // RC_STORE_MAP only yields APPLE or GOOGLE, so a webhook never reads or writes a COMP row.
  const store = ev.store ? RC_STORE_MAP[ev.store] : undefined;
  const userId = await resolveUserId([ev.app_user_id, ev.original_app_user_id, ...(ev.aliases ?? [])]);
  if (!store || !userId) {
    logger.warn({ eventId: ev.id, type: ev.type, store: ev.store }, 'revenuecat event ignored');
    return 'ignored';
  }

  const result = await withPlans<TWebhookResult>(userId, async (tx) => {
    const now = new Date();
    const rows = await tx.subscription.findMany({ where: { userId, store }, orderBy: { updatedAt: 'desc' } });
    if (rows.some((r) => r.lastEventId === ev.id)) return 'duplicate';

    const tier = ev.product_id ? tierFromProduct(ev.product_id) : (rows[0]?.tier ?? 'PLUS');
    const existing = rows.find((r) => r.tier === tier) ?? null;
    const others = rows.filter((r) => r.tier !== tier);
    const mark: TMark = { purchase: ev.purchased_at_ms ?? undefined, event: ev.event_timestamp_ms ?? undefined };
    let replaced = false;
    for (const r of others) replaced ||= before(mark.purchase, (await readMark(tx, r.id)).purchase);
    if ((existing && isLate(mark, await readMark(tx, existing.id))) || (replaced && !(existing && isEnd(ev)))) {
      logger.info({ eventId: ev.id, type: ev.type }, 'late revenuecat event ignored');
      return 'ignored';
    }

    const next = mapRevenueCatEvent(ev, existing, now);
    if (!next) return 'ignored';
    if (START_EVENTS.includes(ev.type)) {
      for (const r of others.filter((o) => isActivePlan(o, now))) await endReplaced(tx, r, new Date(mark.purchase ?? now), next, now);
    }
    const data = {
      ...next,
      graceFrom: graceStart(ev, existing, next, now),
      ...trialMarks(existing, next, now),
      ...(PERIOD_EVENTS.includes(ev.type) ? NEW_PERIOD : problemMarks(existing, next.status, new Date(Math.min(mark.event ?? now.getTime(), now.getTime())))),
      period: periodFromProduct(next.product),
      tier,
      rcAppUserId: ev.app_user_id ?? null,
      lastEventId: ev.id,
    };
    const row = existing
      ? await tx.subscription.update({ where: { id: existing.id }, data })
      : await tx.subscription.create({ data: { userId, store, ...data } });
    await saveMark(tx, row.id, mark);
    return 'updated';
  });
  // The plan is saved. A notice that fails here is sent by the nightly check.
  if (result === 'updated') await tellPlanProblem(userId).catch((err) => logger.warn({ err, userId }, 'plan notice not sent'));
  return result;
};

const getStatus = async (userId: string) => {
  const now = new Date();
  const rows = await prisma.subscription.findMany({ where: { userId }, orderBy: { updatedAt: 'desc' } });
  const sub = pickPlan(rows, now);
  const free = rows.filter((r) => r.store === 'COMP' && isActivePlan(r, now));
  const problem = shownProblem(rows, now);
  const freeEnds = free.map((r) => r.periodEnd?.getTime() ?? null);
  const lastFree = [...free].sort((a, b) => (b.periodEnd?.getTime() ?? Infinity) - (a.periodEnd?.getTime() ?? Infinity))[0];
  const reminderRule = await ruleNumber('COMP_PLUS_REMINDER_DAYS');
  return {
    isPlus: await isPlus(userId),
    // Studio can be used: also in the days of grace after the plan ended, when isPlus is false again.
    isStudio: await isStudio(userId, now),
    // Set while Studio still works although the plan ended or a payment failed: then it turns read-only.
    studioReadOnlyAt: studioReadOnlyAt(rows, await studioGraceDays(), now),
    tier: sub?.tier ?? null,
    status: sub?.status ?? null,
    product: sub?.product ?? null,
    period: sub?.period ?? null,
    trial: sub?.trial ?? false,
    periodEnd: sub?.periodEnd ?? null,
    // A payment that fails or a plan that is over, while no other plan makes up for it.
    problem: problem?.kind ?? null,
    problemAt: problem?.at ?? null,
    store: sub?.store ?? null,
    // End of a free Plus that is running now, also next to a store plan. null = none, or one without an end.
    compUntil: freeEnds.length === 0 || freeEnds.includes(null) ? null : new Date(Math.max(...(freeEnds as number[]))),
    // Free (agency) Plus: we remind the user this many days before it ends. A short grant is reminded later.
    reminderDays: lastFree ? compReminderDays(lastFree, reminderRule) : reminderRule,
  };
};

type TRcEntitlement = NonNullable<TRcSubscriber['entitlements']>[string];

/** One entitlement as the row it should become. null = nothing we can use. */
function planFrom(subscriber: TRcSubscriber, ent: TRcEntitlement | undefined, now: Date) {
  const product = ent?.product_identifier;
  const sub = product ? subscriber.subscriptions?.[product] : undefined;
  const store: TSubStore | undefined = sub?.store ? RC_STORE_MAP[sub.store] : undefined;
  if (!ent || !product || !store) return null;

  const expires = ent.expires_date ? new Date(ent.expires_date) : null;
  const grace = sub?.grace_period_expires_date ? new Date(sub.grace_period_expires_date) : null;
  let status: TSubStatus;
  let periodEnd = expires;
  if (sub?.refunded_at) status = 'CANCELLED';
  else if (grace && grace > now && (sub?.billing_issues_detected_at || (expires && expires <= now))) {
    status = 'GRACE';
    periodEnd = grace;
  } else if (expires && expires <= now) status = 'EXPIRED';
  else status = (sub?.period_type ?? '').toLowerCase() === 'trial' ? 'TRIAL' : 'ACTIVE';

  return {
    store,
    purchase: sub?.purchase_date ? new Date(sub.purchase_date).getTime() : undefined,
    paidUntil: sub?.refunded_at ? null : expires,
    data: { product, period: periodFromProduct(product), tier: tierFromProduct(product), status, trial: status === 'TRIAL', periodEnd },
  };
}
type TPlan = NonNullable<ReturnType<typeof planFrom>>;

/** Running again after a problem is a new period. A plan that was over before we knew it is no news. */
function syncMarks(existing: Subscription | null, plan: TPlan, now: Date) {
  const { status } = plan.data;
  if (status === 'TRIAL' || status === 'ACTIVE') return existing && problemOf(existing, now) ? NEW_PERIOD : {};
  const at = status !== 'GRACE' && plan.data.periodEnd && plan.data.periodEnd < now ? plan.data.periodEnd : now;
  return { ...problemMarks(existing, status, at), ...(existing || status === 'GRACE' ? {} : { endedToldAt: now }) };
}

/** Restore: reads the user's state from RevenueCat REST and writes it to the Subscription rows. */
const sync = async (userId: string, now = new Date()) => {
  const subscriber = await RevenueCatClient.fetchSubscriber(userId);
  const plusId = process.env.REVENUECAT_ENTITLEMENT_ID || RC_DEFAULT_ENTITLEMENT;
  const isLive = (p: TPlan) => ACTIVE_SUB_STATUSES.includes(p.data.status);
  const plans: TPlan[] = [];
  // Studio first: its product grants both entitlements.
  for (const id of [RC_STUDIO_ENTITLEMENT, plusId]) {
    const plan = planFrom(subscriber, subscriber.entitlements?.[id], now);
    if (!plan) continue;
    const same = plans.findIndex((p) => p.data.tier === plan.data.tier);
    if (same < 0) plans.push(plan);
    else if (!isLive(plans[same]) && isLive(plan)) plans[same] = plan;
  }

  await withPlans<void>(userId, async (tx) => {
    const rows = await tx.subscription.findMany({ where: { userId, store: { not: 'COMP' } }, orderBy: { updatedAt: 'desc' } });
    if (!plans.length) {
      // Nothing to restore: close any store row that still claims perks. Free Plus (COMP) is never touched.
      await tx.subscription.updateMany({
        where: { userId, store: { not: 'COMP' }, status: { in: ACTIVE_SUB_STATUSES } },
        // The store no longer knows this purchase for this user, so there are no days of grace either.
        data: { status: 'EXPIRED', periodEnd: now, graceFrom: null, endedAt: now },
      });
      return;
    }
    const main = plans.find(isLive) ?? plans[0];
    for (const plan of plans) {
      const existing = rows.find((r) => r.store === plan.store && r.tier === plan.data.tier);
      // An old plan we never had a row for is of no use next to the main one.
      if (!existing && !isLive(plan) && plan !== main) continue;
      // A webhook told us about a newer purchase while we were asking.
      if (existing && before(plan.purchase, (await readMark(tx, existing.id)).purchase)) continue;
      const graceFrom = plan.paidUntil && !isLive(plan) ? graceAfterEnd(existing ?? null, plan.paidUntil) : plan.paidUntil;
      const data = { ...plan.data, graceFrom, rcAppUserId: userId, ...trialMarks(existing ?? null, plan.data, now), ...syncMarks(existing ?? null, plan, now) };
      const row = existing
        ? await tx.subscription.update({ where: { id: existing.id }, data })
        : await tx.subscription.create({ data: { userId, store: plan.store, ...data } });
      await saveMark(tx, row.id, { purchase: plan.purchase });
    }
    // The tier RevenueCat no longer names was replaced, unless we already know of a later purchase.
    for (const r of rows) {
      if (r.store !== main.store || !isActivePlan(r, now) || plans.some((p) => p.store === r.store && p.data.tier === r.tier)) continue;
      if (!before(main.purchase, (await readMark(tx, r.id)).purchase)) await endReplaced(tx, r, now, main.data, now);
    }
  });
  return getStatus(userId);
};

export const PlusService = { handleWebhook, getStatus, sync };
