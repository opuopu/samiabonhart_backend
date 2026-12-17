import Stripe from 'stripe';

/** PAY-01: payment provider abstraction. Stripe Connect Express, separate charges and transfers. */
export interface ConnectAccountState {
  id: string;
  chargesEnabled: boolean;
  payoutsEnabled: boolean;
  detailsSubmitted: boolean;
}

export interface PaymentProvider {
  createPaymentIntent(input: {
    bookingId: string;
    amountCents: number;
    currency: string;
    idempotencyKey: string;
    /** Default manual (card hold). Tips are captured at once. */
    captureMethod?: 'manual' | 'automatic';
    /** Extra metadata, e.g. { kind: 'tip' }. */
    metadata?: Record<string, string>;
  }): Promise<{ id: string; clientSecret: string | null }>;
  /** Read an intent's client secret again (client retries the payment sheet). */
  getClientSecret(paymentIntentId: string): Promise<{ clientSecret: string | null; status: string }>;
  capture(paymentIntentId: string, idempotencyKey: string): Promise<void>;
  cancel(paymentIntentId: string, idempotencyKey: string): Promise<void>;
  refund(input: { paymentIntentId: string; amountCents: number; idempotencyKey: string }): Promise<{ id: string }>;
  transfer(input: {
    destination: string;
    amountCents: number;
    currency: string;
    transferGroup: string;
    idempotencyKey: string;
  }): Promise<{ id: string }>;
  createConnectAccount(input: { email: string; userId: string }): Promise<{ id: string }>;
  onboardingLink(accountId: string): Promise<string>;
  /** Read a Connect account's capability flags (fallback when account.updated is missed). */
  retrieveAccount(accountId: string): Promise<ConnectAccountState>;
  /** Verify the Stripe-Signature header and parse the event. Throws on a bad signature. */
  constructEvent(rawBody: Buffer | string, signature: string): Stripe.Event;
}

/** Bounds a capture to about 40 seconds, well under ACCEPT_CLAIM_STALE_MS, so a stale accept is never still capturing. */
const CAPTURE_REQUEST = { timeout: 20_000, maxNetworkRetries: 1 } as const;

/** A refund runs while the booking row is locked, so it must end well before REFUND_TX_TIMEOUT_MS. */
const REFUND_REQUEST = { timeout: 12_000, maxNetworkRetries: 1 } as const;

/** Status reads run between a capture and the claim deadline, so they are bounded too. */
const READ_REQUEST = { timeout: 10_000, maxNetworkRetries: 1 } as const;

/**
 * True only when Stripe looked at the request and refused it, so it can never take effect later.
 * Timeouts, connection errors, idempotency conflicts, rate limits and 5xx are not definite.
 */
export function isDefiniteRejection(err: unknown): boolean {
  const type = (err as { type?: unknown } | null)?.type;
  return type === 'StripeCardError' || type === 'StripeInvalidRequestError';
}

export class StripeProvider implements PaymentProvider {
  private stripe: Stripe;

  constructor(
    secretKey: string,
    private webhookSecret: string,
    private connectWebhookSecret: string | undefined,
    private returnUrl: string,
    private refreshUrl: string,
  ) {
    this.stripe = new Stripe(secretKey);
  }

  async createPaymentIntent(input: {
    bookingId: string;
    amountCents: number;
    currency: string;
    idempotencyKey: string;
    captureMethod?: 'manual' | 'automatic';
    metadata?: Record<string, string>;
  }) {
    const pi = await this.stripe.paymentIntents.create(
      {
        amount: input.amountCents,
        currency: input.currency,
        capture_method: input.captureMethod ?? 'manual',
        transfer_group: input.bookingId,
        metadata: { ...input.metadata, bookingId: input.bookingId },
        automatic_payment_methods: { enabled: true },
      },
      { idempotencyKey: input.idempotencyKey },
    );
    return { id: pi.id, clientSecret: pi.client_secret };
  }

  async getClientSecret(paymentIntentId: string) {
    const pi = await this.stripe.paymentIntents.retrieve(paymentIntentId, {}, READ_REQUEST);
    return { clientSecret: pi.client_secret, status: pi.status };
  }

  async capture(paymentIntentId: string, idempotencyKey: string) {
    await this.stripe.paymentIntents.capture(paymentIntentId, {}, { idempotencyKey, ...CAPTURE_REQUEST });
  }

  async cancel(paymentIntentId: string, idempotencyKey: string) {
    await this.stripe.paymentIntents.cancel(paymentIntentId, {}, { idempotencyKey });
  }

  async refund(input: { paymentIntentId: string; amountCents: number; idempotencyKey: string }) {
    const r = await this.stripe.refunds.create(
      { payment_intent: input.paymentIntentId, amount: input.amountCents },
      { idempotencyKey: input.idempotencyKey, ...REFUND_REQUEST },
    );
    return { id: r.id };
  }

  async transfer(input: { destination: string; amountCents: number; currency: string; transferGroup: string; idempotencyKey: string }) {
    const t = await this.stripe.transfers.create(
      {
        amount: input.amountCents,
        currency: input.currency,
        destination: input.destination,
        transfer_group: input.transferGroup,
      },
      { idempotencyKey: input.idempotencyKey },
    );
    return { id: t.id };
  }

  async createConnectAccount(input: { email: string; userId: string }) {
    const a = await this.stripe.accounts.create(
      { type: 'express', email: input.email, metadata: { userId: input.userId } },
      { idempotencyKey: `acct:${input.userId}` },
    );
    return { id: a.id };
  }

  async onboardingLink(accountId: string) {
    const link = await this.stripe.accountLinks.create({
      account: accountId,
      type: 'account_onboarding',
      return_url: this.returnUrl,
      refresh_url: this.refreshUrl,
    });
    return link.url;
  }

  async retrieveAccount(accountId: string): Promise<ConnectAccountState> {
    const a = await this.stripe.accounts.retrieve(accountId);
    return {
      id: a.id,
      chargesEnabled: !!a.charges_enabled,
      payoutsEnabled: !!a.payouts_enabled,
      detailsSubmitted: !!a.details_submitted,
    };
  }

  constructEvent(rawBody: Buffer | string, signature: string): Stripe.Event {
    try {
      return this.stripe.webhooks.constructEvent(rawBody, signature, this.webhookSecret);
    } catch (err) {
      // Connect events (account.updated, payout.*) may be signed with a second endpoint secret.
      if (!this.connectWebhookSecret) throw err;
      return this.stripe.webhooks.constructEvent(rawBody, signature, this.connectWebhookSecret);
    }
  }
}

let provider: PaymentProvider | null = null;

export function getPaymentProvider(): PaymentProvider {
  if (!provider) {
    const key = process.env.STRIPE_SECRET_KEY;
    const whsec = process.env.STRIPE_WEBHOOK_SECRET;
    if (!key || !whsec) throw new Error('STRIPE_SECRET_KEY and STRIPE_WEBHOOK_SECRET must be set');
    provider = new StripeProvider(
      key,
      whsec,
      process.env.STRIPE_CONNECT_WEBHOOK_SECRET || undefined,
      process.env.STRIPE_CONNECT_RETURN_URL || 'makora://payouts/done',
      process.env.STRIPE_CONNECT_REFRESH_URL || 'makora://payouts/retry',
    );
  }
  return provider;
}

/** True when card payments can run: a provider is set, or the Stripe keys are present. */
export function isPaymentConfigured(): boolean {
  return !!provider || !!(process.env.STRIPE_SECRET_KEY && process.env.STRIPE_WEBHOOK_SECRET);
}

/** Swap the provider (tests use a fake; never real Stripe calls). */
export function setPaymentProvider(p: PaymentProvider | null): void {
  provider = p;
}
