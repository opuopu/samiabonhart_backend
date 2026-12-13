// In-memory stand-ins for Prisma and the payment provider. No DB, no Stripe.
import { randomUUID } from 'crypto';
import type { PaymentProvider } from '../../src/modules/Payment/payment.provider';

type Row = Record<string, any>;

function matchValue(actual: any, cond: any): boolean {
  if (cond !== null && typeof cond === 'object' && !(cond instanceof Date) && !Array.isArray(cond)) {
    for (const [op, v] of Object.entries(cond)) {
      const a = actual instanceof Date ? actual.getTime() : actual;
      const b = v instanceof Date ? v.getTime() : v;
      if (op === 'in' && !(v as any[]).includes(actual)) return false;
      if (op === 'notIn' && (v as any[]).includes(actual)) return false;
      if (op === 'lte' && !(a != null && a <= (b as any))) return false;
      if (op === 'lt' && !(a != null && a < (b as any))) return false;
      if (op === 'gte' && !(a != null && a >= (b as any))) return false;
      if (op === 'gt' && !(a != null && a > (b as any))) return false;
      if (op === 'not' && a === b) return false;
    }
    return true;
  }
  if (cond instanceof Date) return actual instanceof Date && actual.getTime() === cond.getTime();
  return actual === cond;
}

const matches = (row: Row, where: Row = {}) => Object.entries(where).every(([k, v]) => matchValue(row[k], v));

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
};

// Prisma returns fresh objects, never live rows.
const copy = (r: Row | undefined) => (r ? { ...r } : null);

export function table(name: string, defaults: () => Row = () => ({})) {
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
    user: table('user'),
    creatorProfile: table('creatorProfile', () => ({ cancelCount: 0, completedCount: 0, payoutReady: false })),
    offer: table('offer'),
    booking: table('booking', () => ({ status: 'REQUESTED', codeAttempts: 0, shareToken: null, updatedAt: new Date() })),
    bookingEvent: table('bookingEvent'),
    delivery: table('delivery'),
    ledgerEntry: table('ledgerEntry'),
    creditEntry: table('creditEntry', () => ({ bookingId: null, expiresAt: null, remainingCents: null, reminderAt: null })),
    promoCode: table('promoCode', () => ({ usedCount: 0 })),
    businessRule: table('businessRule'),
    webhookEvent: table('webhookEvent', () => ({ receivedAt: new Date() })),
    auditLog: table('auditLog', () => ({ at: new Date() })),
    message: table('message', () => ({ system: false, blocked: false, readAt: null })),
    rescheduleRequest: table('rescheduleRequest', () => ({ status: 'PENDING', respondedAt: null })),
    // Webhooks fall through to paid seats when no booking matches, so these tables must exist.
    meetup: table('meetup', () => ({ cancelledAt: null })),
    meetupRsvp: table('meetupRsvp'),
    workshop: table('workshop', () => ({ cancelledAt: null })),
    workshopEnrolment: table('workshopEnrolment'),
  };
  db.$transaction = async (fn: (tx: Row) => Promise<unknown>) => fn(db);
  return db;
}

export type FakeDb = ReturnType<typeof makeDb>;

export function makeProvider(): PaymentProvider & {
  calls: { name: string; args: any }[];
  failCapture: boolean;
  piStatus: string;
  account: { chargesEnabled: boolean; payoutsEnabled: boolean; detailsSubmitted: boolean };
  failRetrieveAccount: boolean;
} {
  const calls: { name: string; args: any }[] = [];
  const p = {
    calls,
    failCapture: false,
    piStatus: 'requires_payment_method',
    account: { chargesEnabled: false, payoutsEnabled: false, detailsSubmitted: false },
    failRetrieveAccount: false,
    async getClientSecret(id: string) {
      calls.push({ name: 'getClientSecret', args: { id } });
      return { clientSecret: `secret_${id}`, status: p.piStatus };
    },
    async createPaymentIntent(args: any) {
      calls.push({ name: 'createPaymentIntent', args });
      return { id: `pi_${args.bookingId}`, clientSecret: 'secret' };
    },
    async capture(id: string, key: string) {
      calls.push({ name: 'capture', args: { id, key } });
      if (p.failCapture) throw new Error('requires_payment_method');
    },
    async cancel(id: string, key: string) {
      calls.push({ name: 'cancel', args: { id, key } });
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
export async function seed(db: FakeDb, opts: { priceCents?: number; mode?: string; verified?: boolean } = {}) {
  const client = await db.user.create({ data: { id: 'client-1', email: 'c@x.io', idStatus: 'NONE' } });
  const creatorUser = await db.user.create({
    data: { id: 'creator-user-1', email: 'k@x.io', idStatus: opts.verified === false ? 'NONE' : 'VERIFIED' },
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
