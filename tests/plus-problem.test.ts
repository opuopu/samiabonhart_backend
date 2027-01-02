import { beforeEach, describe, expect, it, vi } from 'vitest';
import { table } from './booking/fakes';

const h = vi.hoisted(() => {
  process.env.REVENUECAT_WEBHOOK_AUTH = 'secret';
  return { db: null as any, tell: vi.fn(), subscriber: vi.fn() };
});
vi.mock('../src/lib/prisma', () => ({ prisma: new Proxy({}, { get: (_t, k) => h.db[k] }) }));
vi.mock('../src/lib/tell', () => ({ tell: h.tell }));
vi.mock('../src/lib/ruleNumber', async (actual) => ({ ...(await actual<object>()), ruleNumber: async () => 7 }));
vi.mock('../src/modules/Plus/plus.revenuecat', async (actual) => ({ ...(await actual<object>()), RevenueCatClient: { fetchSubscriber: h.subscriber } }));

import { runPlanProblems } from '../src/jobs/planProblemJobs';
import { PlusService } from '../src/modules/Plus/plus.service';

const DAY = 86_400_000;
const at = (days: number) => new Date(Date.now() + days * DAY);
let n = 0;
const event = (type: string, extra: object = {}) =>
  PlusService.handleWebhook('secret', { event: { id: `e${++n}`, type, app_user_id: 'u1', product_id: 'makora_plus_monthly', store: 'APP_STORE', expiration_at_ms: at(30).getTime(), ...extra } });
const sub = (data: object) => h.db.subscription.create({ data: { userId: 'u1', store: 'APPLE', tier: 'PLUS', status: 'ACTIVE', periodEnd: at(10), graceFrom: null, product: 'p', updatedAt: new Date(), ...data } });
const types = () => h.tell.mock.calls.map((c) => c[1]);
const status = () => PlusService.getStatus('u1');

beforeEach(async () => {
  vi.clearAllMocks();
  h.db = {
    user: table('user', () => ({ deletedAt: null })),
    subscription: table('subscription', () => ({ trial: false, lastEventId: null, updatedAt: new Date() }), { user: (s) => h.db.user.rows.filter((u: any) => u.id === s.userId) }),
    webhookEvent: table('webhookEvent'),
    $executeRaw: async () => 0,
    $transaction: (fn: any) => fn(h.db),
  };
  await h.db.user.create({ data: { id: 'u1' } });
});

describe('a failed payment', () => {
  const grace = () => event('BILLING_ISSUE', { grace_period_expiration_at_ms: at(6).getTime() });

  it('in the days of grace: told once, perks go on, and the nightly check stays quiet', async () => {
    await event('INITIAL_PURCHASE');
    expect(await status()).toMatchObject({ isPlus: true, problem: null, problemAt: null });
    await grace();
    await grace();
    await event('BILLING_ISSUE', { grace_period_expiration_at_ms: null });
    expect(await runPlanProblems()).toBe(0);
    expect(types()).toEqual(['plus.payment_failed']);
    expect(h.tell.mock.calls[0][4]).toContain('Your perks keep working until');
    expect(await status()).toMatchObject({ isPlus: false, problem: 'PAYMENT_FAILED', problemAt: expect.any(Date) });
  });

  it('paid again clears it, and the next period may tell again', async () => {
    await event('INITIAL_PURCHASE');
    await grace();
    await event('RENEWAL', { expiration_at_ms: at(60).getTime() });
    expect(await status()).toMatchObject({ problem: null, problemAt: null });
    await grace();
    expect(types()).toEqual(['plus.payment_failed', 'plus.payment_failed']);
  });

  it('switching renewal on again is no new period', async () => {
    await event('INITIAL_PURCHASE');
    await grace();
    await event('UNCANCELLATION');
    await grace();
    expect(types()).toEqual(['plus.payment_failed']);
  });

  it('a Studio plan covers a failed Plus plan, free Plus does not cover a failed Studio plan', async () => {
    await sub({ store: 'GOOGLE', status: 'PAYMENT_FAILED', periodEnd: at(-1) });
    await sub({ tier: 'STUDIO' });
    expect((await status()).problem).toBeNull();
    h.db.subscription.rows[1].status = 'PAYMENT_FAILED';
    h.db.subscription.rows[1].graceFrom = at(-2);
    await sub({ store: 'COMP' });
    expect((await status()).problem).toBe('PAYMENT_FAILED');
    expect(await runPlanProblems()).toBe(1);
    expect(h.tell.mock.calls[0][4]).toContain('Studio keeps working until');
  });
});

describe('a plan that ended', () => {
  it('is shown for 30 days, then no longer', async () => {
    await sub({ status: 'EXPIRED', periodEnd: at(-29), endedAt: at(-29) });
    expect(await status()).toMatchObject({ problem: 'ENDED' });
    h.db.subscription.rows[0].endedAt = at(-31);
    expect(await status()).toMatchObject({ problem: null, problemAt: null });
  });

  it('is told once, by the store message', async () => {
    await event('INITIAL_PURCHASE');
    await event('CANCELLATION', { cancel_reason: 'UNSUBSCRIBE' });
    expect(types()).toEqual([]); // still runs to the end of the period
    await event('EXPIRATION', { expiration_at_ms: Date.now() - 1000 });
    await event('EXPIRATION', { expiration_at_ms: Date.now() - 1000 });
    expect(await runPlanProblems()).toBe(0);
    expect(types()).toEqual(['plus.ended']);
    expect(await status()).toMatchObject({ problem: 'ENDED', problemAt: expect.any(Date) });
  });

  it('free Plus ends by date; a store plan waits a day for a late renewal', async () => {
    await sub({ store: 'COMP', periodEnd: at(-0.1) });
    await h.db.user.create({ data: { id: 'u2' } });
    await sub({ userId: 'u2', periodEnd: at(-0.1) });
    expect(await runPlanProblems()).toBe(1);
    expect(h.tell).toHaveBeenCalledWith('u1', 'plus.ended', expect.anything(), 'Your free Makora Plus has ended', expect.any(String));
    expect(await runPlanProblems(at(1))).toBe(1);
    expect(await runPlanProblems(at(2))).toBe(0);
  });

  it('nothing while another plan gives the same perks, and nothing for an upgrade or a move down', async () => {
    await sub({ store: 'COMP', periodEnd: at(-1) });
    await sub({});
    await sub({ tier: 'STUDIO', status: 'EXPIRED', periodEnd: at(-3) }); // moved down to Plus
    expect((await status()).problem).toBeNull();
    expect(await runPlanProblems()).toBe(0);
  });

  it('free Plus does not hide that Studio ended; Studio goes on for the days of grace', async () => {
    await sub({ tier: 'STUDIO', status: 'EXPIRED', periodEnd: at(-1), graceFrom: at(-1) });
    await sub({ store: 'COMP' });
    expect(await status()).toMatchObject({ isPlus: true, isStudio: true, problem: 'ENDED' });
    expect(await runPlanProblems()).toBe(1);
    expect(h.tell.mock.calls[0][4]).toContain('You can keep using Studio until');
  });

  it('two checks at the same moment send one notice, and a deleted account gets none', async () => {
    await sub({ status: 'EXPIRED', periodEnd: at(-1) });
    await Promise.all([runPlanProblems(), runPlanProblems()]);
    expect(types()).toEqual(['plus.ended']);
    await h.db.user.create({ data: { id: 'gone', deletedAt: new Date() } });
    await sub({ userId: 'gone', status: 'EXPIRED', periodEnd: at(-1) });
    expect(await runPlanProblems()).toBe(0);
  });

  it('restore of an old purchase we never knew tells nothing', async () => {
    h.subscriber.mockResolvedValue({
      entitlements: { plus: { product_identifier: 'makora_plus_monthly', expires_date: at(-400).toISOString() } },
      subscriptions: { makora_plus_monthly: { store: 'app_store', expires_date: at(-400).toISOString() } },
    });
    await PlusService.sync('u1');
    expect(h.db.subscription.rows).toHaveLength(1);
    expect(await runPlanProblems()).toBe(0);
  });
});
