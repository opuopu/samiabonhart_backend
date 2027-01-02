/* In-memory stand-in for the few Prisma calls used by the verification and plus modules. */
import crypto from 'crypto';

type Row = Record<string, any>;

function matchValue(value: any, cond: any): boolean {
  if (cond === null) return value === null || value === undefined;
  if (cond instanceof Date) return value instanceof Date && value.getTime() === cond.getTime();
  if (typeof cond === 'object') {
    if ('in' in cond && !cond.in.includes(value)) return false;
    if ('not' in cond && (cond.not === null ? value == null : value === cond.not)) return false;
    if ('gt' in cond && !(value != null && value > cond.gt)) return false;
    return true;
  }
  return value === cond;
}

export function matches(row: Row, where: Row = {}): boolean {
  return Object.entries(where).every(([k, cond]) => {
    if (k === 'OR') return (cond as Row[]).some((w) => matches(row, w));
    if (k === 'AND') return (cond as Row[]).every((w) => matches(row, w));
    return matchValue(row[k], cond);
  });
}

function table(defaults: () => Row = () => ({})) {
  const rows: Row[] = [];
  const sorted = (list: Row[], orderBy?: Row) => {
    if (!orderBy) return list;
    const [key, dir] = Object.entries(orderBy)[0];
    return [...list].sort((a, b) => (a[key] - b[key]) * (dir === 'desc' ? -1 : 1));
  };
  return {
    rows,
    findUnique: async ({ where }: Row) => rows.find((r) => matches(r, where)) ?? null,
    findFirst: async ({ where, orderBy }: Row = {}) =>
      sorted(rows.filter((r) => matches(r, where)), orderBy)[0] ?? null,
    findMany: async ({ where, orderBy }: Row = {}) => sorted(rows.filter((r) => matches(r, where)), orderBy),
    create: async ({ data }: Row) => {
      const now = new Date();
      const row = { id: crypto.randomUUID(), createdAt: now, updatedAt: now, ...defaults(), ...data };
      rows.push(row);
      return row;
    },
    update: async ({ where, data }: Row) => {
      const row = rows.find((r) => matches(r, where));
      if (!row) throw new Error('not found');
      Object.assign(row, data, { updatedAt: new Date() });
      return row;
    },
    updateMany: async ({ where, data }: Row) => {
      const hit = rows.filter((r) => matches(r, where));
      hit.forEach((r) => Object.assign(r, data, { updatedAt: new Date() }));
      return { count: hit.length };
    },
  };
}

/** WebhookEvent: primary key (provider, id); a repeat insert fails like Prisma (P2002). */
function webhookEvents() {
  const rows: Row[] = [];
  return {
    rows,
    findFirst: async ({ where }: Row) => rows.find((r) => matches(r, where)) ?? null,
    create: async ({ data }: Row) => {
      if (rows.some((r) => r.provider === data.provider && r.id === data.id)) {
        throw Object.assign(new Error('Unique constraint failed'), { code: 'P2002' });
      }
      const row = { receivedAt: new Date(), ...data };
      rows.push(row);
      return row;
    },
    deleteMany: async ({ where }: Row) => {
      const before = rows.length;
      const keep = rows.filter((r) => !matches(r, where));
      rows.splice(0, rows.length, ...keep);
      return { count: before - keep.length };
    },
  };
}

export const fakePrisma: any = {
  user: table(() => ({ idStatus: 'NONE', blueCheck: false, role: 'CREATOR', deletedAt: null })),
  creatorProfile: table(),
  idVerification: table(() => ({ status: 'CREATED', failReason: null, lastEventId: null })),
  subscription: table(() => ({ trial: false, periodEnd: null, lastEventId: null })),
  // The creator has picked one genre (ADR-0022).
  creatorGenre: { count: async () => 1 },
  webhookEvent: webhookEvents(),
  $executeRaw: async () => 0,
  $transaction: async (fn: (tx: any) => any) => fn(fakePrisma),
};

export function resetFake() {
  for (const t of ['user', 'creatorProfile', 'idVerification', 'subscription', 'webhookEvent']) {
    fakePrisma[t].rows.length = 0;
  }
}
