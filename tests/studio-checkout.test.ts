import type Stripe from 'stripe';
import { describe, expect, it, vi } from 'vitest';
import { StripeStudioCheckout } from '../src/modules/Payment/studioCheckout.provider';

// What is sent to Stripe and how its answers are read. Stripe itself is a stand-in.

const refund = (amount: number, status: string) => ({ amount, status });
function setup(charge: object = {}) {
  const create = vi.fn(async (..._args: unknown[]) => ({ id: 're_1' }));
  const retrieve = vi.fn(async (..._args: unknown[]) => ({
    id: 'cs_1', status: 'complete', payment_status: 'paid', url: null, amount_total: 10_000, currency: 'usd', metadata: { studioPaymentId: 'p1' },
    payment_intent: { id: 'pi_1', status: 'succeeded', amount_received: 10_000, latest_charge: { created: 1, disputed: false, amount_refunded: 0, ...charge } },
  }));
  const studio = new StripeStudioCheckout({ refunds: { create }, checkout: { sessions: { retrieve } } } as unknown as Stripe);
  return { create, retrieve, studio, refunded: async () => (await studio.read({ accountId: 'acct_1', sessionId: 'cs_1' })).refundedCents };
}

describe('Studio refunds at Stripe', () => {
  it('asks for the fee back only when there is one to give back', async () => {
    const { create, studio } = setup();
    const input = { accountId: 'acct_1', paymentIntentId: 'pi_1', amountCents: 500, idempotencyKey: 'k' };
    await studio.refund({ ...input, returnFee: false });
    await studio.refund({ ...input, returnFee: true });
    expect(create.mock.calls.map((c) => c[0])).toEqual([
      { payment_intent: 'pi_1', amount: 500 }, { payment_intent: 'pi_1', amount: 500, refund_application_fee: true },
    ]);
    expect(create.mock.calls[0][1]).toMatchObject({ stripeAccount: 'acct_1', idempotencyKey: 'k' });
  });

  it('a refund that waits for balance counts as sent back, a failed or cancelled one does not', async () => {
    const list = (...data: object[]) => ({ refunds: { data, has_more: false } });
    const s = setup(list(refund(3_000, 'pending'), refund(1_000, 'succeeded'), refund(2_000, 'failed'), refund(500, 'canceled')));
    expect(await s.refunded()).toBe(4_000);
    expect(s.retrieve.mock.calls[0][1]).toEqual({ expand: ['payment_intent.latest_charge.refunds'] });
    expect(await setup(list()).refunded()).toBe(0);
    // No list, or more than one page: Stripe's own total.
    expect(await setup({ amount_refunded: 700 }).refunded()).toBe(700);
    expect(await setup({ amount_refunded: 900, refunds: { data: [refund(1, 'succeeded')], has_more: true } }).refunded()).toBe(900);
  });
});
