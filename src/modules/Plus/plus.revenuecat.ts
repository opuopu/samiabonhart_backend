import crypto from 'crypto';
import httpStatus from 'http-status';
import AppError from '../../errors/AppError';
import { RC_API_BASE } from './plus.constant';

/** RevenueCat sends the configured secret as the Authorization header. Constant-time compare. */
export function checkRevenueCatAuth(header: string | undefined, secret: string | undefined): boolean {
  if (!header || !secret) return false;
  const a = crypto.createHash('sha256').update(header).digest();
  const b = crypto.createHash('sha256').update(secret).digest();
  return crypto.timingSafeEqual(a, b);
}

export type TRcSubscriber = {
  entitlements?: Record<string, { expires_date?: string | null; product_identifier?: string }>;
  subscriptions?: Record<
    string,
    {
      expires_date?: string | null;
      purchase_date?: string | null;
      period_type?: string;
      store?: string;
      billing_issues_detected_at?: string | null;
      grace_period_expires_date?: string | null;
      refunded_at?: string | null;
    }
  >;
};

/** GET /subscribers/:id from RevenueCat REST (used for restore). */
export async function fetchSubscriber(appUserId: string): Promise<TRcSubscriber> {
  const key = process.env.REVENUECAT_API_KEY;
  if (!key) throw new AppError(httpStatus.SERVICE_UNAVAILABLE, 'Plus is not set up yet.');
  const res = await fetch(`${RC_API_BASE}/subscribers/${encodeURIComponent(appUserId)}`, {
    headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' },
  });
  if (!res.ok) throw new AppError(httpStatus.BAD_GATEWAY, 'Could not check your purchase. Try again.');
  const json = (await res.json()) as { subscriber?: TRcSubscriber };
  return json.subscriber ?? {};
}

export const RevenueCatClient = { fetchSubscriber };
