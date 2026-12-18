import express from 'express';
import Stripe from 'stripe';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { makeDb } from './fakes';

const h = vi.hoisted(() => ({ db: null as any }));
vi.mock('../../src/lib/prisma', () => ({ prisma: new Proxy({}, { get: (_t, k) => h.db[k] }) }));

import globalErrorHandler from '../../src/middlewares/globalErrorhandler';
import { setPaymentProvider, StripeProvider } from '../../src/modules/Payment/payment.provider';
import { PaymentRoutes } from '../../src/modules/Payment/payment.route';
import { handleStripeEvent, verifyWebhook } from '../../src/modules/Payment/payment.service';

const SECRET = 'whsec_test_secret';
const stripe = new Stripe('sk_test_dummy'); // only used for its offline signing helper
const sign = (payload: string, secret = SECRET) => stripe.webhooks.generateTestHeaderString({ payload, secret });

// Same raw-body capture as src/app.ts.
const app = express();
app.use(express.json({ verify: (req, _res, buf) => ((req as any).rawBody = Buffer.from(buf)) }));
app.use('/api/v1/payments', PaymentRoutes);
app.use(globalErrorHandler);

function event(type: string, object: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  return { id: `evt_${Math.random().toString(36).slice(2)}`, object: 'event', type, data: { object }, ...extra };
}

beforeEach(() => {
  h.db = makeDb();
  setPaymentProvider(new StripeProvider('sk_test_dummy', SECRET, undefined, 'x://r', 'x://f'));
});

describe('webhook signature', () => {
  it('accepts a correctly signed body', () => {
    const payload = JSON.stringify(event('ping', {}));
    expect(verifyWebhook(payload, sign(payload)).type).toBe('ping');
  });
  it('rejects a wrong secret, a changed body and a missing header', () => {
    const payload = JSON.stringify(event('ping', {}));
    expect(() => verifyWebhook(payload, sign(payload, 'whsec_other'))).toThrow(/Invalid webhook signature/);
    expect(() => verifyWebhook(payload.replace('ping', 'pong'), sign(payload))).toThrow(/Invalid webhook signature/);
    expect(() => verifyWebhook(payload, undefined)).toThrow(/Missing webhook signature/);
  });
  it('HTTP: 400 on bad signature, 200 on good one (raw body kept)', async () => {
    const payload = JSON.stringify(event('ping', {}));
    const bad = await request(app).post('/api/v1/payments/webhook').set('Content-Type', 'application/json').set('Stripe-Signature', 't=1,v1=abc').send(payload);
    expect(bad.status).toBe(400);
    const good = await request(app).post('/api/v1/payments/webhook').set('Content-Type', 'application/json').set('Stripe-Signature', sign(payload)).send(payload);
    expect(good.status).toBe(200);
    expect(good.body).toEqual({ received: true, applied: false });
  });
});

describe('webhook idempotency', () => {
  it('dispute event applied once: one chargeback line, one status change', async () => {
    await h.db.booking.create({ data: { id: 'b1', clientId: 'c1', status: 'DELIVERED', paymentIntentId: 'pi_1' } });
    const evt = event('charge.dispute.created', { id: 'dp_1', object: 'dispute', amount: 6000, currency: 'usd', payment_intent: 'pi_1' }) as any;
    expect(await handleStripeEvent(evt)).toBe(true);
    expect(await handleStripeEvent(evt)).toBe(false);
    expect(h.db.ledgerEntry.rows.filter((e: any) => e.kind === 'CHARGEBACK')).toHaveLength(1);
    expect(h.db.booking.rows[0].status).toBe('DISPUTED');
    expect(h.db.bookingEvent.rows).toHaveLength(1);
  });

  it('same dispute through HTTP twice', async () => {
    await h.db.booking.create({ data: { id: 'b1', clientId: 'c1', status: 'RELEASED', paymentIntentId: 'pi_1' } });
    const payload = JSON.stringify(event('charge.dispute.created', { id: 'dp_1', object: 'dispute', amount: 6000, currency: 'usd', payment_intent: 'pi_1' }));
    const send = () => request(app).post('/api/v1/payments/webhook').set('Content-Type', 'application/json').set('Stripe-Signature', sign(payload)).send(payload);
    expect((await send()).body.applied).toBe(true);
    expect((await send()).body.applied).toBe(false);
    expect(h.db.ledgerEntry.rows).toHaveLength(1);
    // Released bookings cannot move to DISPUTED; the chargeback line alone pauses the payout job.
    expect(h.db.booking.rows[0].status).toBe('RELEASED');
  });

  it('account.updated sets payoutReady once', async () => {
    await h.db.creatorProfile.create({ data: { id: 'cp1', userId: 'u1', payoutAccountRef: 'acct_9', payoutReady: false } });
    const evt = event('account.updated', { id: 'acct_9', object: 'account', charges_enabled: true, payouts_enabled: true, details_submitted: true, capabilities: { transfers: 'active' } }) as any;
    expect(await handleStripeEvent(evt)).toBe(true);
    expect(await handleStripeEvent(evt)).toBe(false);
    expect(h.db.creatorProfile.rows[0].payoutReady).toBe(true);
  });

  it('replay is stopped by WebhookEvent before any handler work', async () => {
    await h.db.creatorProfile.create({ data: { id: 'cp1', userId: 'u1', payoutAccountRef: 'acct_9', payoutReady: false } });
    const evt = event('account.updated', { id: 'acct_9', object: 'account', charges_enabled: true, payouts_enabled: true, details_submitted: true, capabilities: { transfers: 'active' } }) as any;
    expect(await handleStripeEvent(evt)).toBe(true);
    // Account flips back; replaying the old "ready" event must not flip it again.
    h.db.creatorProfile.rows[0].payoutReady = false;
    expect(await handleStripeEvent(evt)).toBe(false);
    expect(h.db.creatorProfile.rows[0].payoutReady).toBe(false);
    expect(h.db.webhookEvent.rows).toEqual([expect.objectContaining({ provider: 'stripe', id: evt.id })]);
  });

  it('a handler error frees the event id so the provider retry runs', async () => {
    await h.db.booking.create({ data: { id: 'b1', clientId: 'c1', status: 'DELIVERED', paymentIntentId: 'pi_1' } });
    const evt = event('charge.dispute.created', { id: 'dp_1', object: 'dispute', amount: 6000, currency: 'usd', payment_intent: 'pi_1' }) as any;
    const realTx = h.db.$transaction;
    h.db.$transaction = async () => {
      throw new Error('db down');
    };
    await expect(handleStripeEvent(evt)).rejects.toThrow('db down');
    expect(h.db.webhookEvent.rows).toHaveLength(0);
    h.db.$transaction = realTx;
    expect(await handleStripeEvent(evt)).toBe(true);
    expect(h.db.booking.rows[0].status).toBe('DISPUTED');
  });

  it('payout.paid writes one PAYOUT line per event', async () => {
    await h.db.creatorProfile.create({ data: { id: 'cp1', userId: 'u1', payoutAccountRef: 'acct_9' } });
    const evt = event('payout.paid', { id: 'po_1', object: 'payout', amount: 5400, currency: 'usd' }, { account: 'acct_9' }) as any;
    expect(await handleStripeEvent(evt)).toBe(true);
    expect(await handleStripeEvent(evt)).toBe(false);
    expect(h.db.ledgerEntry.rows).toEqual([expect.objectContaining({ kind: 'PAYOUT', amountCents: 5400, userId: 'u1', status: 'DONE' })]);
  });
});
