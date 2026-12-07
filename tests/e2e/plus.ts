import { expect } from 'vitest';
import { api, TUser, V1 } from './helpers';

let rcSeq = 0;
/** RevenueCat webhook with the shared Authorization secret. */
export function revenueCat(event: Record<string, unknown>, auth = process.env.REVENUECAT_WEBHOOK_AUTH as string) {
  return api().post(`${V1}/plus/webhook`).set('Authorization', auth).send({ event: { id: `rc_e2e_${Date.now()}_${++rcSeq}`, ...event } });
}

/** Store purchase of Plus, monthly, renews in 30 days. */
export async function buyPlus(u: TUser) {
  const r = await revenueCat({ type: 'INITIAL_PURCHASE', app_user_id: u.id, product_id: 'makora_plus_monthly', period_type: 'NORMAL', store: 'APP_STORE', expiration_at_ms: Date.now() + 30 * 86_400_000 });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  expect(r.body.data.result).toBe('updated');
}
