import type Stripe from 'stripe';

// Studio payments (ADR-0026): direct charges on the creator's own connected account through Stripe Checkout.
// The connected accounts have fees_collector "application": Stripe bills its card fee to Makora, so the
// application fee has to cover the card fee as well as the Makora fee.

/** What Stripe itself says about one Checkout Session and the money behind it. */
export interface StudioCheckoutState {
  sessionId: string;
  /** Can still be paid. */
  open: boolean;
  /** The card was charged. Stays true after a refund or dispute. */
  paid: boolean;
  url: string | null;
  paymentIntentId: string | null;
  amountCents: number;
  currency: string;
  /** Our studio_payments id from the session metadata. */
  paymentRef: string | null;
  paidAt: Date | null;
  /** Sent back or on its way: a refund waits at Stripe while the creator's balance is too low. */
  refundedCents: number;
  dispute: 'NONE' | 'OPEN' | 'LOST';
}

export interface StudioCheckoutProvider {
  create(input: {
    accountId: string;
    paymentRef: string;
    amountCents: number;
    feeCents: number;
    currency: string;
    title: string;
    successUrl: string;
    cancelUrl: string;
    expiresAt: Date;
    idempotencyKey: string;
  }): Promise<{ sessionId: string; url: string }>;
  read(input: { accountId: string; sessionId: string }): Promise<StudioCheckoutState>;
  /** Throws when the session is not open any more. */
  expire(input: { accountId: string; sessionId: string }): Promise<void>;
  /** The session a payment intent belongs to, or null. */
  findSession(input: { accountId: string; paymentIntentId: string }): Promise<string | null>;
  /** returnFee gives the application fee back to the creator too. */
  refund(input: { accountId: string; paymentIntentId: string; amountCents: number; returnFee: boolean; idempotencyKey: string }): Promise<{ id: string }>;
}

/** These calls run while the invoice row is locked, so they are bounded. */
const REQUEST = { timeout: 8_000, maxNetworkRetries: 1 } as const;

/**
 * A card refund that the account's balance does not cover is no error: it stays "pending", up to 45 days, and then
 * goes through or fails (docs.stripe.com/connect/charges#refunds). Waiting ones count, or they would be sent again;
 * failed and cancelled ones do not, so they can be.
 */
function refundedOf(charge: Stripe.Charge | null): number {
  const list = charge?.refunds;
  if (!list || list.has_more) return charge?.amount_refunded ?? 0;
  return list.data.filter((r) => r.status !== 'failed' && r.status !== 'canceled').reduce((n, r) => n + r.amount, 0);
}

/** Dispute statuses where the money is back with the creator (or never left). */
const DISPUTE_OVER = ['won', 'warning_closed', 'prevented'];

export class StripeStudioCheckout implements StudioCheckoutProvider {
  constructor(private stripe: Stripe) {}

  async create(input: Parameters<StudioCheckoutProvider['create']>[0]) {
    const metadata = { kind: 'studio', studioPaymentId: input.paymentRef };
    const s = await this.stripe.checkout.sessions.create(
      {
        mode: 'payment',
        // Apple Pay and Google Pay are shown as part of "card".
        allowed_payment_method_types: ['card'],
        wallet_options: { link: { display: 'never' } },
        // The client always pays the exact USD amount on the invoice.
        adaptive_pricing: { enabled: false },
        line_items: [{ quantity: 1, price_data: { currency: input.currency, unit_amount: input.amountCents, product_data: { name: input.title } } }],
        payment_intent_data: { description: input.title, metadata, ...(input.feeCents > 0 ? { application_fee_amount: input.feeCents } : {}) },
        metadata,
        success_url: input.successUrl,
        cancel_url: input.cancelUrl,
        expires_at: Math.floor(input.expiresAt.getTime() / 1000),
      },
      { stripeAccount: input.accountId, idempotencyKey: input.idempotencyKey, ...REQUEST },
    );
    if (!s.url) throw new Error('Stripe returned a checkout session without a link');
    return { sessionId: s.id, url: s.url };
  }

  async read({ accountId, sessionId }: { accountId: string; sessionId: string }): Promise<StudioCheckoutState> {
    const opts = { stripeAccount: accountId, ...REQUEST };
    const s = await this.stripe.checkout.sessions.retrieve(sessionId, { expand: ['payment_intent.latest_charge.refunds'] }, opts);
    const pi = s.payment_intent && typeof s.payment_intent === 'object' ? s.payment_intent : null;
    const charge = pi?.latest_charge && typeof pi.latest_charge === 'object' ? pi.latest_charge : null;
    const paid = s.payment_status === 'paid' && pi?.status === 'succeeded';
    let dispute: StudioCheckoutState['dispute'] = 'NONE';
    if (paid && pi && charge?.disputed) {
      const list = await this.stripe.disputes.list({ payment_intent: pi.id, limit: 100 }, opts);
      if (list.data.some((d) => d.status === 'lost')) dispute = 'LOST';
      else if (list.data.some((d) => !DISPUTE_OVER.includes(d.status))) dispute = 'OPEN';
    }
    return {
      sessionId: s.id,
      open: s.status === 'open',
      paid,
      url: s.url,
      paymentIntentId: pi?.id ?? (typeof s.payment_intent === 'string' ? s.payment_intent : null),
      amountCents: paid && pi ? pi.amount_received : (s.amount_total ?? 0),
      currency: s.currency ?? '',
      paymentRef: s.metadata?.studioPaymentId ?? null,
      paidAt: paid && charge ? new Date(charge.created * 1000) : null,
      refundedCents: refundedOf(charge),
      dispute,
    };
  }

  async expire({ accountId, sessionId }: { accountId: string; sessionId: string }) {
    await this.stripe.checkout.sessions.expire(sessionId, {}, { stripeAccount: accountId, ...REQUEST });
  }

  async findSession({ accountId, paymentIntentId }: { accountId: string; paymentIntentId: string }) {
    const list = await this.stripe.checkout.sessions.list({ payment_intent: paymentIntentId, limit: 1 }, { stripeAccount: accountId, ...REQUEST });
    return list.data[0]?.id ?? null;
  }

  async refund(input: Parameters<StudioCheckoutProvider['refund']>[0]) {
    const r = await this.stripe.refunds.create(
      { payment_intent: input.paymentIntentId, amount: input.amountCents, ...(input.returnFee ? { refund_application_fee: true } : {}) },
      { stripeAccount: input.accountId, idempotencyKey: input.idempotencyKey, ...REQUEST },
    );
    return { id: r.id };
  }
}
