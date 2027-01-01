import httpStatus from 'http-status';
import AppError from '../../errors/AppError';
import { logger } from '../../lib/logger';
import { isPlus, isStudio } from '../../lib/plus';
import { prisma } from '../../lib/prisma';
import { ruleNumber } from '../../lib/ruleNumber';
import { onceForEvent } from '../../lib/webhookEvent';
import {
  ACTIVE_SUB_STATUSES,
  RC_DEFAULT_ENTITLEMENT,
  RC_REFUND_REASONS,
  RC_STORE_MAP,
  RC_STUDIO_ENTITLEMENT,
  tierFromProduct,
  TSubPeriod,
  TSubStatus,
  TSubStore,
} from './plus.constant';
import { checkRevenueCatAuth, RevenueCatClient } from './plus.revenuecat';

export type TRcEvent = {
  id: string;
  type: string;
  app_user_id?: string;
  original_app_user_id?: string;
  aliases?: string[];
  product_id?: string;
  new_product_id?: string;
  period_type?: string;
  expiration_at_ms?: number | null;
  grace_period_expiration_at_ms?: number | null;
  store?: string;
  cancel_reason?: string;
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
      const keep =
        existing && ACTIVE_SUB_STATUSES.includes(existing.status as TSubStatus)
          ? (existing.status as TSubStatus)
          : activeStatus;
      const to = ev.new_product_id ?? product;
      // A move from Studio down to Plus starts at the next renewal, so Studio stays until then.
      const later = !!existing && tierFromProduct(existing.product) === 'STUDIO' && tierFromProduct(to) === 'PLUS';
      return {
        status: keep,
        trial: keep === 'TRIAL',
        periodEnd: expiresAt ?? existing?.periodEnd ?? null,
        product: later ? existing.product : to,
      };
    }
    case 'CANCELLATION':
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

const applyRevenueCatEvent = async (ev: TRcEvent): Promise<TWebhookResult> => {
  // RC_STORE_MAP only yields APPLE or GOOGLE, so a webhook never reads or writes a COMP row.
  const store = ev.store ? RC_STORE_MAP[ev.store] : undefined;
  const userId = await resolveUserId([ev.app_user_id, ev.original_app_user_id, ...(ev.aliases ?? [])]);
  if (!store || !userId) {
    logger.warn({ eventId: ev.id, type: ev.type, store: ev.store }, 'revenuecat event ignored');
    return 'ignored';
  }

  const existing = await prisma.subscription.findFirst({
    where: { userId, store },
    orderBy: { updatedAt: 'desc' },
  });
  if (existing?.lastEventId === ev.id) return 'duplicate';

  const next = mapRevenueCatEvent(ev, existing);
  if (!next) return 'ignored';
  const data = {
    ...next,
    ...trialMarks(existing, next),
    period: periodFromProduct(next.product),
    tier: tierFromProduct(next.product),
    rcAppUserId: ev.app_user_id ?? null,
    lastEventId: ev.id,
  };

  if (!existing) {
    await prisma.subscription.create({ data: { userId, store, ...data } });
    return 'updated';
  }
  const res = await prisma.subscription.updateMany({
    where: { id: existing.id, OR: [{ lastEventId: null }, { lastEventId: { not: ev.id } }] },
    data,
  });
  return res.count === 0 ? 'duplicate' : 'updated';
};

const getStatus = async (userId: string) => {
  const sub = await prisma.subscription.findFirst({
    where: { userId },
    orderBy: { updatedAt: 'desc' },
  });
  return {
    isPlus: await isPlus(userId),
    isStudio: await isStudio(userId),
    tier: sub?.tier ?? null,
    status: sub?.status ?? null,
    product: sub?.product ?? null,
    period: sub?.period ?? null,
    trial: sub?.trial ?? false,
    periodEnd: sub?.periodEnd ?? null,
    store: sub?.store ?? null,
    // Free (agency) Plus: we remind the user this many days before it ends (COMP_PLUS_REMINDER_DAYS).
    reminderDays: await ruleNumber('COMP_PLUS_REMINDER_DAYS'),
  };
};

/** Restore: reads the user's state from RevenueCat REST and writes it to the Subscription row. */
const sync = async (userId: string, now = new Date()) => {
  const subscriber = await RevenueCatClient.fetchSubscriber(userId);
  const entitlementId = process.env.REVENUECAT_ENTITLEMENT_ID || RC_DEFAULT_ENTITLEMENT;
  const live = (e?: { expires_date?: string | null }) => !!e && (!e.expires_date || new Date(e.expires_date) > now);
  const studio = subscriber.entitlements?.[RC_STUDIO_ENTITLEMENT];
  const plus = subscriber.entitlements?.[entitlementId];
  // Studio includes Plus, so it wins unless it ended and Plus did not.
  const ent = live(studio) || !live(plus) ? (studio ?? plus) : plus;
  const productId = ent?.product_identifier;
  const sub = productId ? subscriber.subscriptions?.[productId] : undefined;
  const store: TSubStore | undefined = sub?.store ? RC_STORE_MAP[sub.store] : undefined;

  if (!ent || !productId || !store) {
    // Nothing to restore: close any store row that still claims perks. Free Plus (COMP) is never touched.
    await prisma.subscription.updateMany({
      where: { userId, store: { not: 'COMP' }, status: { in: ACTIVE_SUB_STATUSES } },
      data: { status: 'EXPIRED', periodEnd: now },
    });
    return getStatus(userId);
  }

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

  const data = {
    product: productId,
    period: periodFromProduct(productId),
    tier: tierFromProduct(productId),
    status,
    trial: status === 'TRIAL',
    periodEnd,
    rcAppUserId: userId,
  };
  const existing = await prisma.subscription.findFirst({
    where: { userId, store },
    orderBy: { updatedAt: 'desc' },
  });
  const marks = trialMarks(existing, data, now);
  if (existing) await prisma.subscription.update({ where: { id: existing.id }, data: { ...data, ...marks } });
  else await prisma.subscription.create({ data: { userId, store, ...data, ...marks } });
  return getStatus(userId);
};

export const PlusService = { handleWebhook, getStatus, sync };
