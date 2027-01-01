import Stripe from 'stripe';
import { connectPageUrl } from './payment.return';
import { StripeStudioCheckout, type StudioCheckoutProvider } from './studioCheckout.provider';

/** PAY-01: payment provider abstraction. Stripe Connect Express, separate charges and transfers. */
export interface ConnectAccountState {
  id: string;
  chargesEnabled: boolean;
  payoutsEnabled: boolean;
  detailsSubmitted: boolean;
}

/** A saved card, safe to show the owner. Never the full card number or fingerprint. */
export interface SavedCard {
  id: string;
  brand: string;
  last4: string;
  expMonth: number;
  expYear: number;
}

/** What Stripe itself says about a payment. */
export interface PaymentState {
  id: string;
  status: string;
  amountCents: number;
  /** Held and not captured yet. */
  capturableCents: number;
  receivedCents: number;
  currency: string;
  metadata: Record<string, string>;
}

export interface PaymentProvider {
  createPaymentIntent(input: {
    bookingId: string;
    /** Stripe customer, so the payment sheet can show saved cards and offer to save this one. */
    customerId?: string;
    amountCents: number;
    currency: string;
    idempotencyKey: string;
    /** Default manual (card hold). Tips are captured at once. */
    captureMethod?: 'manual' | 'automatic';
    /** Extra metadata, e.g. { kind: 'tip' }. */
    metadata?: Record<string, string>;
  }): Promise<{ id: string; clientSecret: string | null }>;
  /** Read an intent's client secret again (client retries the payment sheet). */
  getClientSecret(paymentIntentId: string): Promise<{ clientSecret: string | null; status: string; customerId?: string | null }>;
  /** Read the payment from Stripe, to confirm it without a webhook. */
  getPaymentIntent(paymentIntentId: string): Promise<PaymentState>;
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
  /** T-060 saved cards. Metadata holds only the user id (no email or name). */
  createCustomer(input: { userId: string }): Promise<{ id: string }>;
  /** Short-lived key the mobile payment sheet uses to read and save this customer's cards. */
  createEphemeralKey(customerId: string): Promise<{ secret: string }>;
  listCards(customerId: string): Promise<SavedCard[]>;
  /** The customer's default card id (invoice settings), or null. Optional: without it the newest card counts. */
  defaultCardId?(customerId: string): Promise<string | null>;
  /** Detaches only when the card belongs to this customer. False when it does not or does not exist. */
  detachCard(customerId: string, paymentMethodId: string): Promise<boolean>;
  deleteCustomer(customerId: string): Promise<void>;
  /** Verify the Stripe-Signature header and parse the event. Throws on a bad signature. */
  constructEvent(rawBody: Buffer | string, signature: string): Stripe.Event;
  /** Studio invoices and deposits: direct charges on a creator's own account (ADR-0026). */
  studio?: StudioCheckoutProvider;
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

/** We pay creators with transfers, so an account that can take cards but not transfers is not ready. */
export function canReceiveTransfers(a: { capabilities?: { transfers?: string } | null }): boolean {
  return a.capabilities?.transfers === 'active';
}

export class StripeProvider implements PaymentProvider {
  private stripe: Stripe;
  readonly studio: StudioCheckoutProvider;

  constructor(
    secretKey: string,
    private webhookSecret: string,
    private connectWebhookSecret: string | undefined,
    private returnUrl: string,
    private refreshUrl: string,
  ) {
    this.stripe = new Stripe(secretKey);
    this.studio = new StripeStudioCheckout(this.stripe);
  }

  async createPaymentIntent(input: {
    bookingId: string;
    customerId?: string;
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
        // No setup_future_usage: the payment sheet's "save card" box decides.
        ...(input.customerId ? { customer: input.customerId } : {}),
      },
      { idempotencyKey: input.idempotencyKey },
    );
    return { id: pi.id, clientSecret: pi.client_secret };
  }

  async getClientSecret(paymentIntentId: string) {
    const pi = await this.stripe.paymentIntents.retrieve(paymentIntentId, {}, READ_REQUEST);
    const customerId = typeof pi.customer === 'string' ? pi.customer : (pi.customer?.id ?? null);
    return { clientSecret: pi.client_secret, status: pi.status, customerId };
  }

  async getPaymentIntent(paymentIntentId: string): Promise<PaymentState> {
    const pi = await this.stripe.paymentIntents.retrieve(paymentIntentId, {}, READ_REQUEST);
    return {
      id: pi.id,
      status: pi.status,
      amountCents: pi.amount,
      capturableCents: pi.amount_capturable,
      receivedCents: pi.amount_received,
      currency: pi.currency,
      metadata: pi.metadata,
    };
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
    // Stripe refuses Accounts v1 here and must collect losses itself, which it only
    // allows when the account also has the merchant configuration. Makora still charges
    // on the platform and sends the creator a transfer.
    const a = await this.stripe.v2.core.accounts.create(
      {
        contact_email: input.email,
        dashboard: 'express',
        identity: { country: 'us' },
        configuration: {
          merchant: { capabilities: { card_payments: { requested: true } } },
          recipient: { capabilities: { stripe_balance: { stripe_transfers: { requested: true } } } },
        },
        defaults: { currency: 'usd', responsibilities: { losses_collector: 'stripe', fees_collector: 'application' } },
        metadata: { userId: input.userId },
      },
      { idempotencyKey: `acct-v2:${input.userId}` },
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
      chargesEnabled: !!a.charges_enabled && canReceiveTransfers(a),
      payoutsEnabled: !!a.payouts_enabled,
      detailsSubmitted: !!a.details_submitted,
    };
  }

  async createCustomer(input: { userId: string }) {
    const c = await this.stripe.customers.create(
      { metadata: { userId: input.userId } },
      { idempotencyKey: `cus:${input.userId}`, ...READ_REQUEST },
    );
    return { id: c.id };
  }

  async createEphemeralKey(customerId: string) {
    // The key must name an API version; the one this SDK is pinned to.
    const k = await this.stripe.ephemeralKeys.create({ customer: customerId }, { apiVersion: Stripe.API_VERSION, ...READ_REQUEST });
    if (!k.secret) throw new Error('Stripe returned an ephemeral key without a secret');
    return { secret: k.secret };
  }

  async listCards(customerId: string): Promise<SavedCard[]> {
    const list = await this.stripe.customers.listPaymentMethods(customerId, { type: 'card', limit: 100 }, READ_REQUEST);
    return list.data
      .filter((pm) => pm.card)
      .map((pm) => ({
        id: pm.id,
        brand: pm.card!.brand,
        last4: pm.card!.last4,
        expMonth: pm.card!.exp_month,
        expYear: pm.card!.exp_year,
      }));
  }

  async defaultCardId(customerId: string): Promise<string | null> {
    const c = await this.stripe.customers.retrieve(customerId, {}, READ_REQUEST);
    if ((c as Stripe.DeletedCustomer).deleted) return null;
    const pm = (c as Stripe.Customer).invoice_settings?.default_payment_method ?? null;
    return typeof pm === 'string' ? pm : (pm?.id ?? null);
  }

  async detachCard(customerId: string, paymentMethodId: string) {
    let pm: Stripe.PaymentMethod;
    try {
      pm = await this.stripe.paymentMethods.retrieve(paymentMethodId, {}, READ_REQUEST);
    } catch (err) {
      if ((err as { code?: unknown }).code === 'resource_missing') return false;
      throw err;
    }
    const owner = typeof pm.customer === 'string' ? pm.customer : (pm.customer?.id ?? null);
    if (owner !== customerId) return false;
    await this.stripe.paymentMethods.detach(paymentMethodId, {}, READ_REQUEST);
    return true;
  }

  async deleteCustomer(customerId: string) {
    await this.stripe.customers.del(customerId, {}, READ_REQUEST);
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
      connectPageUrl(process.env.STRIPE_CONNECT_RETURN_URL, 'return'),
      connectPageUrl(process.env.STRIPE_CONNECT_REFRESH_URL, 'refresh'),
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
