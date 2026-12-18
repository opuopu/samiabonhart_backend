import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ create: vi.fn(), link: vi.fn(), retrieve: vi.fn() }));
vi.mock('stripe', () => ({
  default: class {
    v2 = { core: { accounts: { create: h.create } } };
    accountLinks = { create: h.link };
    accounts = { retrieve: h.retrieve };
  },
}));

import { getPaymentProvider, setPaymentProvider } from '../../src/modules/Payment/payment.provider';
import { APP_PAYOUT_LINK, PaymentReturnRoutes } from '../../src/modules/Payment/payment.return';

const V1 = 'https://api.example.test/api/v1/payments/connect';

beforeEach(() => {
  vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test_x');
  vi.stubEnv('STRIPE_WEBHOOK_SECRET', 'whsec_x');
  vi.stubEnv('API_PUBLIC_URL', 'https://api.example.test/');
  vi.stubEnv('STRIPE_CONNECT_RETURN_URL', '');
  vi.stubEnv('STRIPE_CONNECT_REFRESH_URL', '');
  setPaymentProvider(null);
  h.create.mockReset().mockResolvedValue({ id: 'acct_1' });
  h.link.mockReset().mockResolvedValue({ url: 'https://connect.example.test/x' });
  h.retrieve.mockReset();
});
afterEach(() => {
  setPaymentProvider(null);
  vi.unstubAllEnvs();
});

describe('payout account setup', () => {
  it('opens an account where Stripe carries losses and transfers are requested', async () => {
    expect(await getPaymentProvider().createConnectAccount({ email: 'a@example.test', userId: 'u1' })).toEqual({ id: 'acct_1' });
    const [body, opts] = h.create.mock.calls[0];
    expect(body.defaults.responsibilities).toEqual({ losses_collector: 'stripe', fees_collector: 'application' });
    expect(body.configuration.recipient.capabilities.stripe_balance.stripe_transfers.requested).toBe(true);
    expect(body.metadata).toEqual({ userId: 'u1' });
    expect(opts.idempotencyKey).toBe('acct-v2:u1');
  });

  it('sends Stripe web addresses, even when an app link is configured', async () => {
    vi.stubEnv('STRIPE_CONNECT_RETURN_URL', 'makora://payouts/done');
    await getPaymentProvider().onboardingLink('acct_1');
    expect(h.link.mock.calls[0][0]).toMatchObject({ return_url: `${V1}/return`, refresh_url: `${V1}/refresh` });
  });

  it('keeps a configured web address', async () => {
    vi.stubEnv('STRIPE_CONNECT_RETURN_URL', 'https://web.example.test/done');
    await getPaymentProvider().onboardingLink('acct_1');
    expect(h.link.mock.calls[0][0].return_url).toBe('https://web.example.test/done');
  });

  it.each([
    ['active', true],
    ['pending', false],
    [undefined, false],
  ])('transfers %s: can be paid = %s', async (transfers, expected) => {
    h.retrieve.mockResolvedValue({ id: 'acct_1', charges_enabled: true, payouts_enabled: true, details_submitted: true, capabilities: { transfers } });
    expect((await getPaymentProvider().retrieveAccount('acct_1')).chargesEnabled).toBe(expected);
  });

  it.each(['return', 'refresh'])('%s page opens without sign-in and leads to the app', async (p) => {
    const res = await request(express().use(PaymentReturnRoutes)).get(`/connect/${p}`);
    expect(res.status).toBe(200);
    expect(res.type).toBe('text/html');
    expect(res.text).toContain(`href="${APP_PAYOUT_LINK}"`);
  });
});
