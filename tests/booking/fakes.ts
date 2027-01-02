// In-memory stand-ins for Prisma and the payment provider. No DB, no Stripe.
import { randomUUID } from 'crypto';
import type { PaymentProvider } from '../../src/modules/Payment/payment.provider';

// Delivery URLs must sit in the creator's own delivery folder.
process.env.S3_PUBLIC_BASE_URL = 'https://cdn.test';
// No storage, so nothing in these tests reaches a real bucket.
process.env.S3_BUCKET = '';
export const deliveryUrl = (n = 1, userId = 'creator-user-1') =>
  `https://cdn.test/users/${userId}/delivery/00000000-0000-4000-8000-${String(n).padStart(12, '0')}.jpg`;

type Row = Record<string, any>;

function matchValue(actual: any, cond: any): boolean {
  if (cond === null) return actual == null;
  if (cond !== null && typeof cond === 'object' && !(cond instanceof Date) && !Array.isArray(cond)) {
    for (const [op, v] of Object.entries(cond)) {
      const a = actual instanceof Date ? actual.getTime() : actual;
      const b = v instanceof Date ? v.getTime() : v;
      if (op === 'startsWith' && !String(actual).startsWith(v as string)) return false;
      if (op === 'endsWith' && !String(actual).endsWith(v as string)) return false;
      if (op === 'contains' && !String(actual).includes(v as string)) return false;
      if (op === 'in' && !(v as any[]).includes(actual)) return false;
      if (op === 'notIn' && (v as any[]).includes(actual)) return false;
      if (op === 'lte' && !(a != null && a <= (b as any))) return false;
      if (op === 'lt' && !(a != null && a < (b as any))) return false;
      if (op === 'gte' && !(a != null && a >= (b as any))) return false;
      if (op === 'gt' && !(a != null && a > (b as any))) return false;
      if (op === 'not' && (b === null ? a == null : a === b)) return false;
    }
    return true;
  }
  if (cond instanceof Date) return actual instanceof Date && actual.getTime() === cond.getTime();
  return actual === cond;
}

type TRelations = Record<string, (row: Row) => Row[]>;

const matchRow = (row: Row, where: Row, rel: TRelations): boolean =>
  Object.entries(where).every(([k, v]) => {
    if (k === 'AND') return (v as Row[]).every((w) => matchRow(row, w, rel));
    if (k === 'OR') return (v as Row[]).some((w) => matchRow(row, w, rel));
    if (rel[k] && v?.some) return rel[k](row).some((r) => matchRow(r, v.some, {}));
    if (rel[k] && v?.none) return !rel[k](row).some((r) => matchRow(r, v.none, {}));
    if (rel[k]) return rel[k](row).some((r) => matchRow(r, v, rel));
    // `startsWith: db.x.fields.y` compares two columns of the same row.
    if (v?.startsWith?.column) return String(row[k]).startsWith(row[v.startsWith.column]);
    return matchValue(row[k], v);
  });

function applyData(row: Row, data: Row) {
  for (const [k, v] of Object.entries(data)) {
    if (v && typeof v === 'object' && 'increment' in v) row[k] = (row[k] ?? 0) + (v as any).increment;
    else if (v !== undefined) row[k] = v;
  }
}

// A unique key is one column or a list of columns (composite key).
const UNIQUE: Record<string, (string | string[])[]> = {
  webhookEvent: [['provider', 'id']],
  booking: ['id', 'paymentIntentId'],
  creatorProfile: ['id', 'userId'],
  ledgerEntry: ['id', 'idempotencyKey'],
  promoCode: ['id', 'code'],
  creatorReferralCode: ['id', 'creatorId', 'code'],
  changeRequest: ['id', ['bookingId', 'round']],
  dataExport: ['userId'],
};

// Prisma returns fresh objects, never live rows.
const copy = (r: Row | undefined) => (r ? { ...r } : null);

export function table(name: string, defaults: () => Row = () => ({}), relations: TRelations = {}) {
  const matches = (row: Row, where: Row = {}) => matchRow(row, where, relations);
  const rows: Row[] = [];
  const uniqueClash = (r: Row) =>
    (UNIQUE[name] ?? ['id']).some((key) => {
      const cols = Array.isArray(key) ? key : [key];
      return cols.every((k) => r[k] != null) && rows.some((x) => cols.every((k) => x[k] === r[k]));
    });
  return {
    rows,
    async findUnique({ where }: Row) {
      return copy(rows.find((r) => matches(r, where)));
    },
    async findFirst({ where }: Row = {}) {
      return copy(rows.find((r) => matches(r, where)));
    },
    async findMany({ where, take }: Row = {}) {
      const out = rows.filter((r) => matches(r, where));
      return (take ? out.slice(0, take) : out).map((r) => ({ ...r }));
    },
    async count({ where }: Row = {}) {
      return rows.filter((r) => matches(r, where)).length;
    },
    async create({ data }: Row) {
      const row = { id: randomUUID(), createdAt: new Date(), ...defaults(), ...data };
      if (uniqueClash(row)) throw Object.assign(new Error('Unique constraint'), { code: 'P2002' });
      rows.push(row);
      return row;
    },
    async createMany({ data, skipDuplicates }: Row) {
      let count = 0;
      for (const d of data as Row[]) {
        const row = { id: randomUUID(), createdAt: new Date(), ...defaults(), ...d };
        if (uniqueClash(row)) {
          if (skipDuplicates) continue;
          throw Object.assign(new Error('Unique constraint'), { code: 'P2002' });
        }
        rows.push(row);
        count++;
      }
      return { count };
    },
    async update({ where, data }: Row) {
      const row = rows.find((r) => matches(r, where));
      if (!row) throw new Error(`${name} not found`);
      applyData(row, data);
      return row;
    },
    async updateMany({ where, data }: Row) {
      const hit = rows.filter((r) => matches(r, where));
      hit.forEach((r) => applyData(r, data));
      return { count: hit.length };
    },
    async deleteMany({ where }: Row = {}) {
      const keep = rows.filter((r) => !matches(r, where));
      const count = rows.length - keep.length;
      rows.splice(0, rows.length, ...keep);
      return { count };
    },
  };
}

export function makeDb() {
  const db: Row = {
    user: table('user', () => ({ signupSource: 'NONE', referredByCreatorId: null, referredAt: null }), {
      clientBookings: (u) => db.booking.rows.filter((b: Row) => b.clientId === u.id),
    }),
    creatorReferralCode: table('creatorReferralCode', () => ({ active: true })),
    creatorProfile: table('creatorProfile', () => ({ cancelCount: 0, completedCount: 0, idStatus: 'VERIFIED', payoutReady: false, marketOpen: true, online: false, availableUntil: null, onlineOffReason: null, nowIgnoredCount: 0 })),
    offer: table('offer'),
    booking: table('booking', () => ({ status: 'REQUESTED', codeAttempts: 0, shareToken: null, kind: 'SCHEDULED', groupId: null, acceptClaimedAt: null, acceptedAt: null, paymentIntentId: null, promoCodeId: null, referralDiscountCents: 0, promoDiscountCents: 0, promoFreedAt: null, voidPending: false, changeRounds: 0, deliveryDueAt: null, extensionRequests: 0, moreTimeGrants: 0, pendingExtensionId: null, updatedAt: new Date() }), {
      ledger: (b) => db.ledgerEntry.rows.filter((e: Row) => e.bookingId === b.id),
    }),
    chatOffer: table('chatOffer', () => ({ status: 'OPEN', conversationId: null, bookingId: null, sourceOfferId: null, acceptedBookingId: null })),
    bookingGroup: table('bookingGroup', () => ({ claimedBookingId: null, claimedAt: null, wonBookingId: null, closedAt: null })),
    bookingEvent: table('bookingEvent'),
    delivery: Object.assign(
      table('delivery', () => ({ round: 1, previewKey: null, previewAttempts: 0, previewRetryAt: null }), {
        booking: (d) => db.booking.rows.filter((b: Row) => b.id === d.bookingId),
      }),
      { fields: { fileUrl: { column: 'fileUrl' } } },
    ),
    changeRequest: table('changeRequest', () => ({ answeredAt: null })),
    deliveryExtension: table('deliveryExtension', () => ({ status: 'PENDING', reason: null, answeredAt: null })),
    ledgerEntry: table('ledgerEntry'),
    creditEntry: table('creditEntry', () => ({ bookingId: null, expiresAt: null, remainingCents: null, reminderAt: null })),
    promoCode: table('promoCode', () => ({ usedCount: 0 })),
    businessRule: table('businessRule'),
    webhookEvent: table('webhookEvent', () => ({ receivedAt: new Date() })),
    auditLog: table('auditLog', () => ({ at: new Date() })),
    review: table('review', () => ({ tipCents: 0, tipPaymentIntentId: null, tipStartedAt: null }), {
      booking: (r) => db.booking.rows.filter((b: Row) => b.id === r.bookingId),
      ledger: (b) => db.ledgerEntry.rows.filter((e: Row) => e.bookingId === b.id),
    }),
    message: table('message', () => ({ system: false, blocked: false, readAt: null })),
    rescheduleRequest: table('rescheduleRequest', () => ({ status: 'PENDING', respondedAt: null })),
    // Webhooks fall through to paid seats when no booking matches, so these tables must exist.
    meetup: table('meetup', () => ({ cancelledAt: null })),
    meetupRsvp: table('meetupRsvp'),
    workshop: table('workshop', () => ({ cancelledAt: null })),
    workshopEnrolment: table('workshopEnrolment'),
    strike: table('strike', () => ({ liftedAt: null })),
    block: table('block'),
    favorite: table('favorite'),
    dataExport: table('dataExport', () => ({ storageKey: null })),
    studioEvent: table('studioEvent'), // the creator's Studio calendar: empty
    $executeRaw: async () => 0, // advisory locks
  };
  // One transaction at a time, and a throw puts every table back (like a real rollback).
  let queue: Promise<unknown> = Promise.resolve();
  db.$transaction = (fn: (tx: Row) => Promise<unknown>) => {
    const run = async () => {
      const tables = Object.values(db).filter((t) => Array.isArray(t?.rows));
      const before = tables.map((t) => t.rows.map((r: Row) => ({ ...r })));
      try {
        return await fn(db);
      } catch (err) {
        tables.forEach((t, i) => t.rows.splice(0, t.rows.length, ...before[i]));
        throw err;
      }
    };
    const out = queue.then(run);
    queue = out.catch(() => undefined);
    return out;
  };
  return db;
}

export type FakeDb = ReturnType<typeof makeDb>;

export function makeProvider(): PaymentProvider & {
  calls: { name: string; args: any }[];
  failCapture: boolean;
  /** Stripe error class of a failed capture. */
  captureError: string;
  failCancel: boolean;
  failStatus: boolean;
  piStatus: string;
  account: { chargesEnabled: boolean; payoutsEnabled: boolean; detailsSubmitted: boolean };
  failRetrieveAccount: boolean;
  piOver: Record<string, unknown>;
  /** Saved cards per Stripe customer (T-060). */
  cards: Record<string, { id: string; brand: string; last4: string; expMonth: number; expYear: number; fingerprint?: string }[]>;
  piCustomer: string | null;
} {
  const calls: { name: string; args: any }[] = [];
  const p = {
    calls,
    failCapture: false,
    captureError: 'StripeInvalidRequestError',
    failCancel: false,
    failStatus: false,
    piStatus: 'requires_payment_method',
    account: { chargesEnabled: false, payoutsEnabled: false, detailsSubmitted: false },
    failRetrieveAccount: false,
    cards: {} as Record<string, { id: string; brand: string; last4: string; expMonth: number; expYear: number; fingerprint?: string }[]>,
    piCustomer: null as string | null,
    async getClientSecret(id: string) {
      calls.push({ name: 'getClientSecret', args: { id } });
      if (p.failStatus) throw new Error('stripe unavailable');
      return { clientSecret: `secret_${id}`, status: p.piStatus, customerId: p.piCustomer };
    },
    /** What Stripe knows: the intent as it was created, in `piStatus`. `piOver` fakes a payment that differs. */
    piOver: {} as Record<string, unknown>,
    async getPaymentIntent(id: string) {
      calls.push({ name: 'getPaymentIntent', args: { id } });
      if (p.failStatus) throw new Error('stripe unavailable');
      const made = calls.find((c) => c.name === 'createPaymentIntent' && (c.args.piId ?? `pi_${c.args.bookingId}`) === id)?.args;
      const amountCents = made?.amountCents ?? 0;
      return {
        id, status: p.piStatus, amountCents, currency: made?.currency ?? 'usd',
        capturableCents: p.piStatus === 'requires_capture' ? amountCents : 0,
        receivedCents: p.piStatus === 'succeeded' ? amountCents : 0,
        metadata: { ...made?.metadata, bookingId: made?.bookingId },
        ...p.piOver,
      } as any;
    },
    async createCustomer(args: { userId: string }) {
      calls.push({ name: 'createCustomer', args });
      return { id: `cus_${args.userId}` };
    },
    async createEphemeralKey(customerId: string) {
      calls.push({ name: 'createEphemeralKey', args: { customerId } });
      return { secret: `ek_${customerId}` };
    },
    async listCards(customerId: string) {
      calls.push({ name: 'listCards', args: { customerId } });
      return (p.cards[customerId] ?? []) as any;
    },
    async detachCard(customerId: string, paymentMethodId: string) {
      calls.push({ name: 'detachCard', args: { customerId, paymentMethodId } });
      const list = p.cards[customerId] ?? [];
      const i = list.findIndex((c) => c.id === paymentMethodId);
      if (i < 0) return false;
      list.splice(i, 1);
      return true;
    },
    async deleteCustomer(customerId: string) {
      calls.push({ name: 'deleteCustomer', args: { customerId } });
    },
    async createPaymentIntent(args: any) {
      calls.push({ name: 'createPaymentIntent', args });
      return { id: `pi_${args.bookingId}`, clientSecret: 'secret' };
    },
    async capture(id: string, key: string) {
      calls.push({ name: 'capture', args: { id, key } });
      if (p.failCapture) throw Object.assign(new Error('capture failed'), { type: p.captureError });
    },
    async cancel(id: string, key: string) {
      calls.push({ name: 'cancel', args: { id, key } });
      if (p.failCancel) throw new Error('stripe unavailable');
    },
    async refund(args: any) {
      calls.push({ name: 'refund', args });
      return { id: `re_${args.idempotencyKey}` };
    },
    async transfer(args: any) {
      calls.push({ name: 'transfer', args });
      return { id: `tr_${args.idempotencyKey}` };
    },
    async createConnectAccount(args: any) {
      calls.push({ name: 'createConnectAccount', args });
      return { id: 'acct_new' };
    },
    async onboardingLink() {
      return 'https://connect.stripe.test/onboard';
    },
    async retrieveAccount(id: string) {
      calls.push({ name: 'retrieveAccount', args: { id } });
      if (p.failRetrieveAccount) throw new Error('stripe unavailable');
      return { id, ...p.account };
    },
    constructEvent(): any {
      throw new Error('not used');
    },
  };
  return p;
}

/** Seed a verified, payout-ready creator with one offer, and a client. */
export async function seed(db: FakeDb, opts: { priceCents?: number; mode?: string; verified?: boolean; arrivalLimits?: boolean } = {}) {
  // Most tests walk a booking through its steps in one go; only the tests about the opening times keep the limits.
  if (!opts.arrivalLimits) {
    for (const key of ['ON_THE_WAY_OPEN_BEFORE_MIN', 'CHECKIN_OPEN_BEFORE_MIN']) await db.businessRule.create({ data: { key, value: 1_000_000 } });
  }
  const client = await db.user.create({ data: { id: 'client-1', email: 'c@x.io', idStatus: 'NONE' } });
  const creatorUser = await db.user.create({
    data: { id: 'creator-user-1', email: 'k@x.io', idStatus: opts.verified === false ? 'NONE' : 'VERIFIED', blueCheck: opts.verified !== false },
  });
  const creator = await db.creatorProfile.create({
    data: { id: 'creator-1', userId: creatorUser.id, status: 'APPROVED', payoutReady: true, payoutAccountRef: 'acct_1' },
  });
  const offer = await db.offer.create({
    data: { id: 'offer-1', creatorId: creator.id, mode: opts.mode ?? 'FORME', priceCents: opts.priceCents ?? 6000, currency: 'usd', active: true },
  });
  return { client, creatorUser, creator, offer };
}

export const inHours = (h: number, from = new Date()) => new Date(from.getTime() + h * 3_600_000);
