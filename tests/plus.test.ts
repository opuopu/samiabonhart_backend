import jwt from 'jsonwebtoken';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  process.env.JWT_ACCESS_SECRET = 'test-access-secret';
  process.env.REVENUECAT_WEBHOOK_AUTH = 'Bearer rc_test_secret';
});
vi.mock('../src/lib/prisma', async () => ({ prisma: (await import('./helpers/fakePrisma')).fakePrisma }));

import app from '../src/app';
import { isPlus, isStudio } from '../src/lib/plus';
import { graceStart } from '../src/modules/Plus/plus.service';
import { RevenueCatClient } from '../src/modules/Plus/plus.revenuecat';
import { fakePrisma, resetFake } from './helpers/fakePrisma';

const AUTH = 'Bearer rc_test_secret';
const DAY = 86_400_000;
let userId: string;
let n = 0;

const ev = (type: string, extra: Record<string, unknown> = {}) => ({
  api_version: '1.0',
  event: {
    id: `evt_${++n}`,
    type,
    app_user_id: userId,
    original_app_user_id: userId,
    aliases: [userId],
    product_id: 'makora_plus_monthly',
    period_type: 'NORMAL',
    expiration_at_ms: Date.now() + 30 * DAY,
    store: 'APP_STORE',
    ...extra,
  },
});

const send = (body: unknown, auth = AUTH) =>
  request(app).post('/api/v1/plus/webhook').set('Authorization', auth).send(body);

beforeEach(async () => {
  resetFake();
  userId = (await fakePrisma.user.create({ data: { email: 'p@x.io', handle: 'p', role: 'CLIENT' } })).id;
});

describe('RevenueCat webhook auth and idempotency', () => {
  it('401 on wrong Authorization', async () => {
    expect((await send(ev('INITIAL_PURCHASE'), 'Bearer wrong')).status).toBe(401);
    expect(fakePrisma.subscription.rows).toHaveLength(0);
  });

  it('same event id twice is applied once', async () => {
    const body = ev('INITIAL_PURCHASE');
    expect((await send(body)).body.data.result).toBe('updated');
    expect((await send(body)).body.data.result).toBe('duplicate');
    expect(fakePrisma.subscription.rows).toHaveLength(1);
    expect(fakePrisma.webhookEvent.rows).toEqual([expect.objectContaining({ provider: 'revenuecat', id: body.event.id })]);
  });

  it('an old event replayed after a newer one is skipped (WebhookEvent)', async () => {
    const buy = ev('INITIAL_PURCHASE');
    const expire = ev('EXPIRATION');
    await send(buy);
    await send(expire);
    expect(fakePrisma.subscription.rows[0].status).toBe('EXPIRED');
    expect((await send(buy)).body.data.result).toBe('duplicate');
    expect(fakePrisma.subscription.rows[0].status).toBe('EXPIRED');
  });

  it('unknown user is acknowledged but ignored', async () => {
    const res = await send(ev('INITIAL_PURCHASE', { app_user_id: 'nobody', original_app_user_id: 'nobody', aliases: [] }));
    expect(res.status).toBe(200);
    expect(res.body.data.result).toBe('ignored');
  });
});

describe('each event -> isPlus', () => {
  it('INITIAL_PURCHASE -> true (ACTIVE, monthly)', async () => {
    await send(ev('INITIAL_PURCHASE'));
    expect(fakePrisma.subscription.rows[0]).toMatchObject({ status: 'ACTIVE', period: 'MONTHLY', store: 'APPLE' });
    expect(await isPlus(userId)).toBe(true);
  });

  it('TRIAL (INITIAL_PURCHASE with period_type TRIAL) -> true', async () => {
    await send(ev('INITIAL_PURCHASE', { period_type: 'TRIAL', expiration_at_ms: Date.now() + 3 * DAY }));
    expect(fakePrisma.subscription.rows[0]).toMatchObject({ status: 'TRIAL', trial: true });
    expect(await isPlus(userId)).toBe(true);
  });

  it('RENEWAL -> true, period end moves', async () => {
    await send(ev('INITIAL_PURCHASE', { period_type: 'TRIAL' }));
    const end = Date.now() + 60 * DAY;
    await send(ev('RENEWAL', { expiration_at_ms: end }));
    expect(fakePrisma.subscription.rows[0]).toMatchObject({ status: 'ACTIVE', trial: false });
    expect(fakePrisma.subscription.rows[0].periodEnd.getTime()).toBe(end);
    expect(await isPlus(userId)).toBe(true);
  });

  it('CANCELLATION (auto-renew off) -> true until period end', async () => {
    await send(ev('INITIAL_PURCHASE'));
    await send(ev('CANCELLATION', { cancel_reason: 'UNSUBSCRIBE' }));
    expect(await isPlus(userId)).toBe(true);
  });

  it('CANCELLATION refund -> false', async () => {
    await send(ev('INITIAL_PURCHASE'));
    await send(ev('CANCELLATION', { cancel_reason: 'CUSTOMER_SUPPORT', expiration_at_ms: Date.now() - 1000 }));
    expect(fakePrisma.subscription.rows[0].status).toBe('CANCELLED');
    expect(await isPlus(userId)).toBe(false);
  });

  it('BILLING_ISSUE in grace -> true; without grace -> false', async () => {
    await send(ev('INITIAL_PURCHASE'));
    await send(ev('BILLING_ISSUE', { grace_period_expiration_at_ms: Date.now() + 6 * DAY }));
    expect(fakePrisma.subscription.rows[0].status).toBe('GRACE');
    expect(await isPlus(userId)).toBe(true);
    await send(ev('BILLING_ISSUE', { grace_period_expiration_at_ms: null }));
    expect(fakePrisma.subscription.rows[0].status).toBe('PAYMENT_FAILED');
    expect(await isPlus(userId)).toBe(false);
  });

  it('EXPIRATION -> false', async () => {
    await send(ev('INITIAL_PURCHASE'));
    await send(ev('EXPIRATION', { expiration_at_ms: Date.now() - 1000 }));
    expect(fakePrisma.subscription.rows[0].status).toBe('EXPIRED');
    expect(await isPlus(userId)).toBe(false);
  });

  it('PRODUCT_CHANGE -> true, new product and period', async () => {
    await send(ev('INITIAL_PURCHASE'));
    await send(ev('PRODUCT_CHANGE', { new_product_id: 'makora_plus_annual' }));
    expect(fakePrisma.subscription.rows[0]).toMatchObject({ product: 'makora_plus_annual', period: 'ANNUAL' });
    expect(await isPlus(userId)).toBe(true);
  });
});

describe('GET /plus/status and POST /plus/sync', () => {
  const token = () => jwt.sign({ id: userId, email: 'p@x.io', role: 'CLIENT' }, 'test-access-secret');

  it('status reflects the webhook', async () => {
    await send(ev('INITIAL_PURCHASE'));
    const res = await request(app).get('/api/v1/plus/status').set('Authorization', `Bearer ${token()}`);
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ isPlus: true, status: 'ACTIVE', store: 'APPLE' });
  });

  it('status carries reminderDays for free Plus (COMP_PLUS_REMINDER_DAYS, default 30)', async () => {
    const res = await request(app).get('/api/v1/plus/status').set('Authorization', `Bearer ${token()}`);
    expect(res.status).toBe(200);
    expect(res.body.data.reminderDays).toBe(30);
  });

  it('sync restores from RevenueCat (mocked)', async () => {
    const spy = vi.spyOn(RevenueCatClient, 'fetchSubscriber').mockResolvedValue({
      entitlements: { plus: { product_identifier: 'makora_plus_weekly', expires_date: new Date(Date.now() + 5 * DAY).toISOString() } },
      subscriptions: { makora_plus_weekly: { store: 'play_store', period_type: 'normal' } },
    });
    const res = await request(app).post('/api/v1/plus/sync').set('Authorization', `Bearer ${token()}`);
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ isPlus: true, status: 'ACTIVE', period: 'WEEKLY', store: 'GOOGLE' });
    spy.mockRestore();
  });

  it('sync with no entitlement ends active rows', async () => {
    await send(ev('INITIAL_PURCHASE'));
    const spy = vi.spyOn(RevenueCatClient, 'fetchSubscriber').mockResolvedValue({});
    const res = await request(app).post('/api/v1/plus/sync').set('Authorization', `Bearer ${token()}`);
    expect(res.body.data.isPlus).toBe(false);
    spy.mockRestore();
  });
});

describe('Makora Studio tier (ADR-0026)', () => {
  const token = () => jwt.sign({ id: userId, email: 'p@x.io', role: 'CLIENT' }, 'test-access-secret');
  const STUDIO = { product_id: 'makora_studio_monthly' };
  const status = async () => (await request(app).get('/api/v1/plus/status').set('Authorization', `Bearer ${token()}`)).body.data;
  const state = async () => [(await status()).tier, await isStudio(userId), await isPlus(userId)];

  it('buying Studio gives Studio and Plus; buying Plus gives no Studio', async () => {
    await send(ev('INITIAL_PURCHASE', STUDIO));
    expect(await state()).toEqual(['STUDIO', true, true]);
    resetFake();
    userId = (await fakePrisma.user.create({ data: { email: 'q@x.io', handle: 'q', role: 'CLIENT' } })).id;
    await send(ev('INITIAL_PURCHASE'));
    expect(await state()).toEqual(['PLUS', false, true]);
  });

  it('Plus to Studio starts at once', async () => {
    await send(ev('INITIAL_PURCHASE'));
    await send(ev('PRODUCT_CHANGE', { new_product_id: 'makora_studio_annual' }));
    await send(ev('RENEWAL', { product_id: 'makora_studio_annual' }));
    expect(await state()).toEqual(['STUDIO', true, true]);
    expect(fakePrisma.subscription.rows.map((r: any) => [r.tier, r.status])).toEqual([['PLUS', 'EXPIRED'], ['STUDIO', 'ACTIVE']]);
  });

  it('Studio to Plus keeps Studio until the renewal', async () => {
    await send(ev('INITIAL_PURCHASE', STUDIO));
    await send(ev('PRODUCT_CHANGE', { ...STUDIO, new_product_id: 'makora_plus_monthly' }));
    expect(await state()).toEqual(['STUDIO', true, true]);
    await send(ev('RENEWAL', { product_id: 'makora_plus_monthly' }));
    // The Studio plan ended now: the days of grace run next to Plus.
    expect(await state()).toEqual(['PLUS', true, true]);
    expect(await isStudio(userId, new Date(Date.now() + 7 * DAY))).toBe(false);
  });

  it('sync with both entitlements picks Studio, or Plus when Studio ended', async () => {
    const at = (days: number) => new Date(Date.now() + days * DAY).toISOString();
    const both = (studioDays: number) => ({
      entitlements: {
        plus: { product_identifier: 'makora_plus_monthly', expires_date: at(20) },
        studio: { product_identifier: 'makora_studio_monthly', expires_date: at(studioDays) },
      },
      subscriptions: { makora_plus_monthly: { store: 'app_store', period_type: 'normal' }, makora_studio_monthly: { store: 'app_store', period_type: 'normal' } },
    });
    const spy = vi.spyOn(RevenueCatClient, 'fetchSubscriber').mockResolvedValue(both(5));
    const sync = async () => (await request(app).post('/api/v1/plus/sync').set('Authorization', `Bearer ${token()}`)).body.data;
    expect(await sync()).toMatchObject({ isPlus: true, isStudio: true, tier: 'STUDIO' });
    spy.mockResolvedValue(both(-1));
    const ended = await sync();
    expect(ended).toMatchObject({ isPlus: true, isStudio: true, tier: 'PLUS' });
    expect(Math.abs(Date.parse(ended.studioReadOnlyAt) - Date.now() - 6 * DAY)).toBeLessThan(5_000);
    spy.mockResolvedValue(both(-8));
    fakePrisma.subscription.rows.length = 0;
    expect(await sync()).toMatchObject({ isPlus: true, isStudio: false, tier: 'PLUS', studioReadOnlyAt: null });
    spy.mockRestore();
  });
});

describe('moving between Plus and Studio: late and mixed-up events', () => {
  const token = () => jwt.sign({ id: userId, email: 'p@x.io', role: 'CLIENT' }, 'test-access-secret');
  const call = async (method: 'get' | 'post', path: string) => (await request(app)[method](`/api/v1/plus/${path}`).set('Authorization', `Bearer ${token()}`)).body.data;
  const T0 = Date.now() - 10 * DAY;
  /** An event about the purchase of day `bought`, made on day `made`. */
  const on = (type: string, product: 'plus' | 'studio', bought: number, made: number, extra: Record<string, unknown> = {}) =>
    ev(type, { product_id: `makora_${product}_monthly`, purchased_at_ms: T0 + bought * DAY, event_timestamp_ms: T0 + made * DAY, expiration_at_ms: T0 + (bought + 30) * DAY, ...extra });
  const result = async (body: unknown) => (await send(body)).body.data.result;
  const row = (tier: string) => fakePrisma.subscription.rows.find((r: any) => r.tier === tier);

  for (const [name, start] of [['App Store', 'RENEWAL'], ['Google Play', 'INITIAL_PURCHASE']] as const) {
    it(`${name}: nothing late about the old Plus touches Studio`, async () => {
      await send(on('INITIAL_PURCHASE', 'plus', 0, 0));
      await send(on(start, 'studio', 5, 5));
      const studio = { ...row('STUDIO') };
      for (const late of [
        on('RENEWAL', 'plus', 0, 4), on('BILLING_ISSUE', 'plus', 0, 6, { grace_period_expiration_at_ms: Date.now() + 20 * DAY }),
        on('CANCELLATION', 'plus', 0, 6, { cancel_reason: 'UNSUBSCRIBE' }), on('EXPIRATION', 'plus', 0, 6),
        on('CANCELLATION', 'plus', 0, 7, { cancel_reason: 'CUSTOMER_SUPPORT' }), on('PRODUCT_CHANGE', 'plus', 0, 5, { new_product_id: 'makora_studio_monthly' }),
      ]) await send(late);
      expect(row('STUDIO')).toEqual(studio);
      expect(await call('get', 'status')).toMatchObject({ isStudio: true, tier: 'STUDIO', status: 'ACTIVE', product: 'makora_studio_monthly' });
      // The old Plus is over, so it does not come back when Studio ends.
      await send(on('EXPIRATION', 'studio', 5, 8));
      expect(await isPlus(userId)).toBe(false);
      expect(await call('get', 'status')).toMatchObject({ tier: 'STUDIO', status: 'EXPIRED' });
    });
  }

  it('the same the other way round: late Studio events do not touch Plus', async () => {
    await send(on('INITIAL_PURCHASE', 'studio', 0, 0, { expiration_at_ms: T0 + 5 * DAY }));
    await send(on('RENEWAL', 'plus', 5, 5));
    const plus = { ...row('PLUS') };
    expect(await result(on('RENEWAL', 'studio', 0, 4))).toBe('ignored');
    expect(await result(on('BILLING_ISSUE', 'studio', 0, 6, { grace_period_expiration_at_ms: Date.now() + 20 * DAY }))).toBe('ignored');
    await send(on('EXPIRATION', 'studio', 0, 6, { expiration_at_ms: T0 + 5 * DAY }));
    expect(row('PLUS')).toEqual(plus);
    // Studio ended 5 days ago.
    expect([await isStudio(userId), await isPlus(userId)]).toEqual([true, true]);
    expect(await isStudio(userId, new Date(T0 + 12 * DAY))).toBe(false);
  });

  it('the Studio purchase arrives before the older Plus one', async () => {
    await send(on('RENEWAL', 'studio', 5, 5));
    expect(await result(on('INITIAL_PURCHASE', 'plus', 0, 0))).toBe('ignored');
    expect(fakePrisma.subscription.rows).toHaveLength(1);
    expect(await isStudio(userId)).toBe(true);
  });

  it('a downgrade that Apple charges early keeps Studio until its last paid hour', async () => {
    await send(on('INITIAL_PURCHASE', 'studio', -19.5, -19.5)); // ends half a day from now
    await send(on('RENEWAL', 'plus', 10.5, 10));
    expect([await isStudio(userId), await isPlus(userId)]).toEqual([true, true]);
    expect(await isStudio(userId, new Date(T0 + 17.4 * DAY))).toBe(true);
    expect(await isStudio(userId, new Date(T0 + 17.6 * DAY))).toBe(false);
    expect(await isPlus(userId, new Date(T0 + 11 * DAY))).toBe(true);
  });

  it('a later choice alone starts nothing', async () => {
    await send(on('INITIAL_PURCHASE', 'plus', 0, 0));
    expect(await result(on('PRODUCT_CHANGE', 'plus', 0, 1, { new_product_id: 'makora_studio_monthly' }))).toBe('ignored');
    expect(await isStudio(userId)).toBe(false);
  });

  it('within one plan an older event never undoes a newer one', async () => {
    await send(on('RENEWAL', 'plus', 5, 5));
    expect(await result(on('EXPIRATION', 'plus', -25, 6))).toBe('ignored');
    await send(on('CANCELLATION', 'plus', 5, 8, { cancel_reason: 'CUSTOMER_SUPPORT' }));
    expect(await result(on('UNCANCELLATION', 'plus', 5, 7))).toBe('ignored');
    expect(row('PLUS').status).toBe('CANCELLED');
  });

  it('a billing problem keeps the grace period in any order of its two events', async () => {
    const grace = Date.now() + 6 * DAY;
    const two = () => [on('BILLING_ISSUE', 'plus', -20, 10, { grace_period_expiration_at_ms: grace }), on('CANCELLATION', 'plus', -20, 10, { cancel_reason: 'BILLING_ERROR' })];
    for (const events of [two(), two().reverse()]) {
      fakePrisma.subscription.rows.length = 0;
      await send(on('INITIAL_PURCHASE', 'plus', -20, -20));
      for (const e of events) await send(e);
      expect(row('PLUS')).toMatchObject({ status: 'GRACE', periodEnd: new Date(grace) });
    }
  });

  it('a Plus trial that goes on as paid Studio counts as a converted Plus trial', async () => {
    await send(on('INITIAL_PURCHASE', 'plus', 8, 8, { period_type: 'TRIAL' }));
    await send(on('RENEWAL', 'studio', 9, 9));
    expect(row('PLUS').trialConvertedAt).toBeInstanceOf(Date);
    expect(row('STUDIO').trialStartedAt).toBeUndefined();
  });

  it('after a restore found Studio, a late Plus renewal is still ignored', async () => {
    await send(on('INITIAL_PURCHASE', 'plus', 0, 0));
    const ent = { product_identifier: 'makora_studio_monthly', expires_date: new Date(T0 + 35 * DAY).toISOString() };
    const spy = vi.spyOn(RevenueCatClient, 'fetchSubscriber').mockResolvedValue({
      entitlements: { plus: ent, studio: ent },
      subscriptions: { makora_studio_monthly: { store: 'app_store', period_type: 'normal', purchase_date: new Date(T0 + 5 * DAY).toISOString() } },
    });
    expect(await call('post', 'sync')).toMatchObject({ isStudio: true, tier: 'STUDIO' });
    spy.mockRestore();
    expect(row('PLUS').status).toBe('EXPIRED');
    expect(await result(on('RENEWAL', 'plus', 0, 4))).toBe('ignored');
  });

  it('status shows Studio, then store Plus, then free Plus, then what ended last', async () => {
    const at = (days: number) => new Date(Date.now() + days * DAY);
    const add = (tier: string, store: string, status: string, periodEnd: Date) =>
      fakePrisma.subscription.create({ data: { userId, tier, store, status, periodEnd, product: `${store}-${tier}`, period: 'MONTHLY' } });
    await add('STUDIO', 'GOOGLE', 'EXPIRED', at(-3));
    await add('PLUS', 'GOOGLE', 'EXPIRED', at(-9));
    expect(await call('get', 'status')).toMatchObject({ tier: 'STUDIO', status: 'EXPIRED', compUntil: null });
    const free = await add('PLUS', 'COMP', 'ACTIVE', at(200));
    expect(await call('get', 'status')).toMatchObject({ store: 'COMP', compUntil: free.periodEnd.toISOString() });
    await add('PLUS', 'APPLE', 'ACTIVE', at(5));
    expect(await call('get', 'status')).toMatchObject({ tier: 'PLUS', store: 'APPLE', compUntil: free.periodEnd.toISOString() });
    const studio = await add('STUDIO', 'APPLE', 'ACTIVE', at(4));
    studio.updatedAt = at(-50);
    expect(await call('get', 'status')).toMatchObject({ tier: 'STUDIO', store: 'APPLE', isStudio: true, compUntil: free.periodEnd.toISOString() });
    free.periodEnd = at(-1);
    expect((await call('get', 'status')).compUntil).toBeNull();
  });
});

describe('Studio in the 7 days after a plan (STUDIO_GRACE_DAYS)', () => {
  const token = () => jwt.sign({ id: userId, email: 'p@x.io', role: 'CLIENT' }, 'test-access-secret');
  const status = async () => (await request(app).get('/api/v1/plus/status').set('Authorization', `Bearer ${token()}`)).body.data;
  const studio = (type: string, extra: Record<string, unknown> = {}) => send(ev(type, { product_id: 'makora_studio_monthly', ...extra }));
  const row = () => fakePrisma.subscription.rows[0];
  const openOn = (from: number, day: number) => isStudio(userId, new Date(from + day * DAY));

  it('day 6 is open, from day 7 on it is read-only; Plus ends with the plan', async () => {
    const end = Date.now() - 1000;
    await studio('INITIAL_PURCHASE', { expiration_at_ms: end });
    for (const expired of [false, true]) {
      // The same before and after the store tells us.
      if (expired) await studio('EXPIRATION', { expiration_at_ms: end, expiration_reason: 'UNSUBSCRIBE' });
      expect([await openOn(end, 6), await openOn(end, 7 - 1e-6), await openOn(end, 7), await openOn(end, 8)]).toEqual([true, true, false, false]);
      expect(await isPlus(userId)).toBe(false);
      expect(await status()).toMatchObject({ isPlus: false, isStudio: true, tier: 'STUDIO', periodEnd: new Date(end).toISOString(), studioReadOnlyAt: new Date(end + 7 * DAY).toISOString() });
    }
    // The same end told again starts nothing new.
    await studio('EXPIRATION', { expiration_at_ms: end });
    expect(row().graceFrom).toEqual(new Date(end));
  });

  it('the status has no such day while a plan runs, also when it was cancelled for later, and after the days are over', async () => {
    await studio('INITIAL_PURCHASE');
    expect((await status()).studioReadOnlyAt).toBeNull();
    await studio('CANCELLATION', { cancel_reason: 'UNSUBSCRIBE' });
    expect(await status()).toMatchObject({ isStudio: true, studioReadOnlyAt: null });
    row().status = 'EXPIRED';
    row().graceFrom = new Date(Date.now() - 8 * DAY);
    expect(await status()).toMatchObject({ isStudio: false, studioReadOnlyAt: null });
  });

  it('a payment that failed: the longer of both graces counts, never both', async () => {
    const end = Date.now() - 1000;
    for (const [storeDays, open] of [[16, 16], [3, 7]] as const) {
      fakePrisma.subscription.rows.length = 0;
      const graceEnd = end + storeDays * DAY;
      await studio('INITIAL_PURCHASE', { expiration_at_ms: end });
      // Some stores name the end of their grace as the date of the event.
      await studio('BILLING_ISSUE', { expiration_at_ms: graceEnd, grace_period_expiration_at_ms: graceEnd });
      expect(row()).toMatchObject({ status: 'GRACE', graceFrom: new Date(end) });
      expect((await status()).studioReadOnlyAt).toBe(new Date(end + open * DAY).toISOString());
      expect([await openOn(end, open - 0.01), await openOn(end, open)]).toEqual([true, false]);
      expect(graceStart({ id: 'x', type: 'EXPIRATION', expiration_at_ms: graceEnd }, row(), { status: 'EXPIRED', trial: false, periodEnd: new Date(graceEnd), product: 's' }, new Date(graceEnd + 1))).toEqual(new Date(end));
    }
  });

  it('no store grace: open for 7 days although Plus stops', async () => {
    const end = Date.now() - 1000;
    await studio('INITIAL_PURCHASE', { expiration_at_ms: end });
    await studio('BILLING_ISSUE', { expiration_at_ms: end });
    expect(await status()).toMatchObject({ status: 'PAYMENT_FAILED', isPlus: false, isStudio: true, studioReadOnlyAt: new Date(end + 7 * DAY).toISOString() });
  });

  it('a refunded or revoked plan closes at once and stays closed', async () => {
    const past = Date.now() - 1000;
    for (const [type, extra] of [['CANCELLATION', { cancel_reason: 'CUSTOMER_SUPPORT' }], ['EXPIRATION', { expiration_reason: 'DEVELOPER_INITIATED' }], ['EXPIRATION', { expiration_reason: 'CUSTOMER_SUPPORT' }]] as const) {
      fakePrisma.subscription.rows.length = 0;
      await studio('INITIAL_PURCHASE');
      await studio(type, { expiration_at_ms: past, ...extra });
      expect(await isStudio(userId)).toBe(false);
      await studio('EXPIRATION', { expiration_at_ms: past });
      expect(await status()).toMatchObject({ isStudio: false, studioReadOnlyAt: null });
      // Bought again: a normal plan with its days of grace.
      await studio('INITIAL_PURCHASE');
      expect(row().graceFrom).toBeInstanceOf(Date);
    }
  });

  it('a restore never brings the days back after a refund', async () => {
    const expires = new Date(Date.now() - DAY).toISOString();
    const answer = (refunded: string | null) => ({
      entitlements: { studio: { product_identifier: 'makora_studio_monthly', expires_date: expires } },
      subscriptions: { makora_studio_monthly: { store: 'app_store', period_type: 'normal', refunded_at: refunded } },
    });
    const spy = vi.spyOn(RevenueCatClient, 'fetchSubscriber');
    const sync = async () => (await request(app).post('/api/v1/plus/sync').set('Authorization', `Bearer ${token()}`)).body.data;
    for (const refunded of [expires, null, null]) {
      spy.mockResolvedValue(answer(refunded));
      expect(await sync()).toMatchObject({ isStudio: false, studioReadOnlyAt: null });
    }
    spy.mockRestore();
  });
});
