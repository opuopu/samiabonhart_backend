import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeDb, makeProvider, seed } from './booking/fakes';

// GET /payments/methods/default: brand and last 4 of the caller's own default card.

const h = vi.hoisted(() => ({ db: null as any }));
vi.mock('../src/lib/prisma', () => ({ prisma: new Proxy({}, { get: (_t, k) => h.db[k] }) }));
vi.mock('../src/lib/notify', () => ({ notify: vi.fn().mockResolvedValue(null) }));

import { clearBusinessRuleCache } from '../src/lib/businessRules';
import { clearDefaultCardCache, getDefaultCard, removeSavedCard } from '../src/modules/Payment/payment.customer';
import { setPaymentProvider, StripeProvider } from '../src/modules/Payment/payment.provider';

const CLIENT = 'client-1';
const CUS = `cus_${CLIENT}`;
let provider: ReturnType<typeof makeProvider>;
const calls = (name: string) => provider.calls.filter((c) => c.name === name);
const user = (id = CLIENT) => h.db.user.rows.find((u: any) => u.id === id);
const visa = { id: 'pm_new', brand: 'visa', last4: '4242', expMonth: 12, expYear: 2030, fingerprint: 'fp', number: '4242424242424242' };
const mc = { id: 'pm_old', brand: 'mastercard', last4: '4444', expMonth: 1, expYear: 2031 };

beforeEach(async () => {
  h.db = makeDb();
  provider = makeProvider();
  setPaymentProvider(provider);
  clearBusinessRuleCache();
  clearDefaultCardCache();
  await seed(h.db);
});

afterEach(() => setPaymentProvider(null));

describe('default card', () => {
  it('no Stripe customer: null and Stripe is not called', async () => {
    expect(await getDefaultCard(CLIENT)).toBeNull();
    expect(calls('listCards')).toHaveLength(0);
  });

  it('returns only safe fields of the newest card, never the full number or fingerprint', async () => {
    user().stripeCustomerId = CUS;
    provider.cards[CUS] = [visa, mc];
    const card = await getDefaultCard(CLIENT);
    expect(card).toEqual({ id: 'pm_new', brand: 'visa', last4: '4242', expMonth: 12, expYear: 2030 });
    expect(JSON.stringify(card)).not.toContain('4242424242424242');
    expect(calls('listCards')[0].args).toEqual({ customerId: CUS });
  });

  it("prefers Stripe's default card when the provider names one", async () => {
    user().stripeCustomerId = CUS;
    provider.cards[CUS] = [visa, mc];
    (provider as any).defaultCardId = vi.fn(async () => 'pm_old');
    expect(await getDefaultCard(CLIENT)).toMatchObject({ id: 'pm_old', brand: 'mastercard', last4: '4444' });
  });

  it("only reads the caller's own customer, never another user's cards", async () => {
    user().stripeCustomerId = CUS;
    provider.cards[CUS] = [];
    provider.cards.cus_other = [mc];
    expect(await getDefaultCard(CLIENT)).toBeNull();
    expect(calls('listCards').map((c) => c.args.customerId)).toEqual([CUS]);
  });

  it('caches for a short time and forgets after a card is removed', async () => {
    user().stripeCustomerId = CUS;
    provider.cards[CUS] = [visa, mc];
    const t = Date.now();
    await getDefaultCard(CLIENT, t);
    await getDefaultCard(CLIENT, t + 1000);
    expect(calls('listCards')).toHaveLength(1);
    await removeSavedCard(CLIENT, 'pm_new');
    expect(await getDefaultCard(CLIENT, t + 2000)).toMatchObject({ id: 'pm_old' });
    expect(await getDefaultCard(CLIENT, t + 2000 + 61_000)).toMatchObject({ id: 'pm_old' });
    expect(calls('listCards')).toHaveLength(3);
  });

  it('StripeProvider.defaultCardId reads invoice settings and handles a deleted customer', async () => {
    const p = new StripeProvider('sk_test_dummy', 'whsec', undefined, 'x://r', 'x://f');
    const retrieve = vi.fn(async (id: string) =>
      id === 'cus_gone' ? { id, deleted: true } : { id, invoice_settings: { default_payment_method: id === CUS ? 'pm_1' : null } },
    );
    (p as any).stripe = { customers: { retrieve } };
    expect(await p.defaultCardId(CUS)).toBe('pm_1');
    expect(await p.defaultCardId('cus_none')).toBeNull();
    expect(await p.defaultCardId('cus_gone')).toBeNull();
  });
});
