import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeDb, makeProvider } from './fakes';

const h = vi.hoisted(() => ({ db: null as any }));
vi.mock('../../src/lib/prisma', () => ({ prisma: new Proxy({}, { get: (_t, k) => h.db[k] }) }));

import { setPaymentProvider } from '../../src/modules/Payment/payment.provider';
import { payoutStatus, resetPayoutSyncThrottle } from '../../src/modules/Payment/payment.service';

let provider: ReturnType<typeof makeProvider>;
const retrieveCalls = () => provider.calls.filter((c) => c.name === 'retrieveAccount').length;
const stored = () => h.db.creatorProfile.rows[0].payoutReady;

beforeEach(async () => {
  h.db = makeDb();
  provider = makeProvider();
  setPaymentProvider(provider);
  resetPayoutSyncThrottle();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-13T10:00:00Z'));
  await h.db.creatorProfile.create({ data: { id: 'cr-1', userId: 'u-1', payoutAccountRef: 'acct_1', payoutReady: false } });
});

afterEach(() => {
  vi.useRealTimers();
  setPaymentProvider(null);
});

describe('GET /payments/connect/status fallback sync', () => {
  it('flips payoutReady to true when Stripe says the account is ready', async () => {
    provider.account = { chargesEnabled: true, payoutsEnabled: true, detailsSubmitted: true };
    const res = await payoutStatus('u-1');
    expect(res.payoutReady).toBe(true);
    expect(stored()).toBe(true);
    expect(provider.calls.find((c) => c.name === 'retrieveAccount')?.args).toEqual({ id: 'acct_1' });
  });

  it('stays false when any flag is missing', async () => {
    provider.account = { chargesEnabled: true, payoutsEnabled: false, detailsSubmitted: true };
    const res = await payoutStatus('u-1');
    expect(res.payoutReady).toBe(false);
    expect(stored()).toBe(false);
    expect(retrieveCalls()).toBe(1);
  });

  it('asks Stripe at most once per 30 s per creator', async () => {
    await payoutStatus('u-1');
    await payoutStatus('u-1');
    vi.setSystemTime(new Date('2026-12-13T10:00:29Z'));
    await payoutStatus('u-1');
    expect(retrieveCalls()).toBe(1);

    vi.setSystemTime(new Date('2026-12-13T10:00:31Z'));
    provider.account = { chargesEnabled: true, payoutsEnabled: true, detailsSubmitted: true };
    expect((await payoutStatus('u-1')).payoutReady).toBe(true);
    expect(retrieveCalls()).toBe(2);
  });

  it('does not call Stripe when already ready or without an account', async () => {
    h.db.creatorProfile.rows[0].payoutReady = true;
    expect((await payoutStatus('u-1')).payoutReady).toBe(true);
    h.db.creatorProfile.rows[0].payoutReady = false;
    h.db.creatorProfile.rows[0].payoutAccountRef = null;
    expect((await payoutStatus('u-1')).payoutReady).toBe(false);
    expect(retrieveCalls()).toBe(0);
  });

  it('returns the stored value when the provider fails', async () => {
    provider.failRetrieveAccount = true;
    const res = await payoutStatus('u-1');
    expect(res.payoutReady).toBe(false);
    expect(stored()).toBe(false);
    expect(retrieveCalls()).toBe(1);
  });
});
