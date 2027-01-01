import type { StudioCheckoutProvider, StudioCheckoutState } from '../../src/modules/Payment/studioCheckout.provider';

type TSession = StudioCheckoutState & { accountId: string; feeCents: number; title: string; feeReturned: boolean };

/** In-memory Stripe Checkout on connected accounts. Like Stripe, a session is only found with its own account. */
export class FakeStudioCheckout implements StudioCheckoutProvider {
  sessions = new Map<string, TSession>();
  refunds: { paymentIntentId: string; amountCents: number; returnFee: boolean }[] = [];
  /** Runs once, right before the next expire: the client pays at the last moment. */
  beforeExpire: (() => void) | null = null;
  /** The next refund is made, but its answer is lost. */
  loseRefundAnswer = false;
  refuseRefunds = false;
  private keys = new Map<string, unknown>();
  private n = 0;

  reset() {
    this.sessions.clear();
    this.refunds = [];
    this.keys.clear();
    this.beforeExpire = null;
    this.loseRefundAnswer = false;
    this.refuseRefunds = false;
  }

  private of(accountId: string, sessionId: string) {
    const s = this.sessions.get(sessionId);
    if (!s || s.accountId !== accountId) throw new Error(`No such checkout session ${sessionId} on ${accountId}`);
    return s;
  }

  async create(input: Parameters<StudioCheckoutProvider['create']>[0]) {
    const sessionId = `cs_e2e_${++this.n}_${Date.now()}`;
    const url = `https://checkout.example.test/${sessionId}`;
    this.sessions.set(sessionId, {
      sessionId, url, open: true, paid: false, paymentIntentId: null, amountCents: input.amountCents, currency: input.currency, paymentRef: input.paymentRef,
      paidAt: null, refundedCents: 0, dispute: 'NONE', accountId: input.accountId, feeCents: input.feeCents, title: input.title, feeReturned: false,
    });
    return { sessionId, url };
  }

  async read({ accountId, sessionId }: { accountId: string; sessionId: string }) {
    return { ...this.of(accountId, sessionId) };
  }

  async expire({ accountId, sessionId }: { accountId: string; sessionId: string }) {
    const hook = this.beforeExpire;
    this.beforeExpire = null;
    hook?.();
    const s = this.of(accountId, sessionId);
    if (!s.open) throw new Error('This session is not open');
    s.open = false;
  }

  async findSession({ accountId, paymentIntentId }: { accountId: string; paymentIntentId: string }) {
    return [...this.sessions.values()].find((s) => s.accountId === accountId && s.paymentIntentId === paymentIntentId)?.sessionId ?? null;
  }

  async refund(input: Parameters<StudioCheckoutProvider['refund']>[0]) {
    if (this.refuseRefunds) throw Object.assign(new Error('Insufficient funds'), { type: 'StripeInvalidRequestError' });
    if (!this.keys.has(input.idempotencyKey)) {
      const s = [...this.sessions.values()].find((x) => x.paymentIntentId === input.paymentIntentId && x.accountId === input.accountId);
      if (!s?.paid || input.amountCents <= 0 || s.refundedCents + input.amountCents > s.amountCents) throw new Error('Refund is not possible');
      s.refundedCents += input.amountCents;
      s.feeReturned = input.returnFee;
      this.refunds.push({ paymentIntentId: input.paymentIntentId, amountCents: input.amountCents, returnFee: input.returnFee });
      this.keys.set(input.idempotencyKey, { id: `re_${this.refunds.length}` });
    }
    if (this.loseRefundAnswer) {
      this.loseRefundAnswer = false;
      throw Object.assign(new Error('timeout'), { type: 'StripeConnectionError' });
    }
    return this.keys.get(input.idempotencyKey) as { id: string };
  }

  /** The session behind a checkout link. */
  byUrl(url: string) {
    return this.sessions.get(url.split('/').pop() as string) as TSession;
  }

  /** The client pays on the Stripe page. */
  pay(url: string, evenIfClosed = false) {
    const s = this.byUrl(url);
    if (!s.open && !evenIfClosed) throw new Error('This session is not open');
    Object.assign(s, { open: false, paid: true, url: null, paymentIntentId: `pi_${s.sessionId}`, paidAt: new Date() });
    return s;
  }
}
