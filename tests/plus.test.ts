import jwt from 'jsonwebtoken';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  process.env.JWT_ACCESS_SECRET = 'test-access-secret';
  process.env.REVENUECAT_WEBHOOK_AUTH = 'Bearer rc_test_secret';
});
vi.mock('../src/lib/prisma', async () => ({ prisma: (await import('./helpers/fakePrisma')).fakePrisma }));

import app from '../src/app';
import { isPlus } from '../src/lib/plus';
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
