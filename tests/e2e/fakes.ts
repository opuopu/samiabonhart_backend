import type Stripe from 'stripe';
import type { TEmail } from '../../src/lib/email';
import type { PaymentProvider } from '../../src/modules/Payment/payment.provider';
import { FakeStudioCheckout } from './studioFake';

// Stand-ins for external services. Nothing here talks to the network.

export const STRIPE_SIG = 'e2e-stripe-signature';

type TIntent = {
  id: string;
  amount: number;
  currency: string;
  captureMethod: 'manual' | 'automatic';
  status: 'requires_payment_method' | 'requires_capture' | 'succeeded' | 'canceled';
  metadata: Record<string, string>;
  capturedCents: number;
  refundedCents: number;
};

let seq = 0;
const next = (p: string) => `${p}_e2e_${++seq}`;

/** In-memory Stripe. Refunds only work on captured money, like the real thing. */
export class FakeStripe implements PaymentProvider {
  studio = new FakeStudioCheckout();
  intents = new Map<string, TIntent>();
  refunds: { id: string; paymentIntentId: string; amountCents: number }[] = [];
  transfers: { id: string; destination: string; amountCents: number; transferGroup: string }[] = [];
  private keys = new Map<string, unknown>();

  reset() {
    this.intents.clear();
    this.refunds = [];
    this.transfers = [];
    this.keys.clear();
    this.studio.reset();
  }

  private once<T>(key: string, fn: () => T): T {
    if (this.keys.has(key)) return this.keys.get(key) as T;
    const out = fn();
    this.keys.set(key, out);
    return out;
  }

  async createPaymentIntent(input: Parameters<PaymentProvider['createPaymentIntent']>[0]) {
    return this.once(`pi:${input.idempotencyKey}`, () => {
      const id = next('pi');
      this.intents.set(id, {
        id,
        amount: input.amountCents,
        currency: input.currency,
        captureMethod: input.captureMethod ?? 'manual',
        status: 'requires_payment_method',
        metadata: { ...input.metadata, bookingId: input.bookingId },
        capturedCents: 0,
        refundedCents: 0,
      });
      return { id, clientSecret: `${id}_secret` };
    });
  }

  intent(id: string): TIntent {
    const pi = this.intents.get(id);
    if (!pi) throw new Error(`No such payment intent ${id}`);
    return pi;
  }

  async getClientSecret(id: string) {
    const pi = this.intent(id);
    return { clientSecret: `${id}_secret`, status: pi.status, customerId: null };
  }

  async getPaymentIntent(id: string) {
    const pi = this.intent(id);
    return {
      id, status: pi.status, amountCents: pi.amount, currency: 'usd', metadata: pi.metadata as Record<string, string>,
      capturableCents: pi.status === 'requires_capture' ? pi.amount : 0, receivedCents: pi.capturedCents,
    };
  }

  async createCustomer(input: { userId: string }) {
    return this.once(`cus:${input.userId}`, () => ({ id: next('cus') }));
  }

  async createEphemeralKey(customerId: string) {
    return { secret: `ek_${customerId}` };
  }

  async listCards() {
    return [];
  }

  async detachCard() {
    return false;
  }

  async deleteCustomer() {}

  async capture(id: string, key: string) {
    this.once(`capture:${key}`, () => {
      const pi = this.intent(id);
      if (pi.status !== 'requires_capture') throw new Error(`Cannot capture ${id} in ${pi.status}`);
      pi.status = 'succeeded';
      pi.capturedCents = pi.amount;
    });
  }

  async cancel(id: string, key: string) {
    this.once(`cancel:${key}`, () => {
      const pi = this.intent(id);
      if (pi.status === 'succeeded') throw new Error(`Cannot cancel captured ${id}`);
      pi.status = 'canceled';
    });
  }

  async refund(input: { paymentIntentId: string; amountCents: number; idempotencyKey: string }) {
    return this.once(`refund:${input.idempotencyKey}`, () => {
      const pi = this.intent(input.paymentIntentId);
      if (input.amountCents <= 0 || pi.capturedCents - pi.refundedCents < input.amountCents) {
        throw new Error(`Refund ${input.amountCents} is more than captured on ${pi.id}`);
      }
      pi.refundedCents += input.amountCents;
      const r = { id: next('re'), paymentIntentId: pi.id, amountCents: input.amountCents };
      this.refunds.push(r);
      return { id: r.id };
    });
  }

  async transfer(input: Parameters<PaymentProvider['transfer']>[0]) {
    return this.once(`transfer:${input.idempotencyKey}`, () => {
      const t = { id: next('tr'), destination: input.destination, amountCents: input.amountCents, transferGroup: input.transferGroup };
      this.transfers.push(t);
      return { id: t.id };
    });
  }

  async createConnectAccount() {
    return { id: next('acct') };
  }

  async onboardingLink(accountId: string) {
    return `https://connect.example.test/${accountId}`;
  }

  async retrieveAccount(accountId: string) {
    return { id: accountId, chargesEnabled: true, payoutsEnabled: true, detailsSubmitted: true };
  }

  constructEvent(rawBody: Buffer | string, signature: string): Stripe.Event {
    if (signature !== STRIPE_SIG) throw new Error('bad signature');
    return JSON.parse(rawBody.toString()) as Stripe.Event;
  }

  /** The client finished the payment sheet: manual intents are held, automatic ones are charged. */
  authorize(id: string) {
    const pi = this.intent(id);
    if (pi.captureMethod === 'automatic') {
      pi.status = 'succeeded';
      pi.capturedCents = pi.amount;
    } else pi.status = 'requires_capture';
    return pi;
  }
}

export const fakeStripe = new FakeStripe();

export const outbox: TEmail[] = [];
export const pushes: unknown[] = [];

let inquirySeq = 0;
export const fakePersona = {
  createInquiry: async () => ({ inquiryId: `inq_e2e_${++inquirySeq}` }),
  resumeInquiry: async () => ({ sessionToken: 'e2e-session' }),
  hostedLink: (id: string) => `https://withpersona.example.test/verify?inquiry-id=${id}`,
};
