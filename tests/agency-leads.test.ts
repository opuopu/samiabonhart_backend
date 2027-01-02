import jwt from 'jsonwebtoken';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { makeDb, table } from './booking/fakes';

// ADR-0026: agency leads, Studio numbers for admins, and the limits of the Studio rules.

const h = vi.hoisted(() => {
  process.env.JWT_ACCESS_SECRET = 'test-secret';
  return { db: null as any, sendEmail: vi.fn() };
});
vi.mock('../src/lib/prisma', () => ({ prisma: new Proxy({}, { get: (_t, k) => h.db[k] }) }));
vi.mock('../src/lib/email', () => ({ sendEmail: h.sendEmail }));

import app from '../src/app';
import { clearBusinessRuleCache } from '../src/lib/businessRules';
import { assertStudioRule } from '../src/modules/Admin/admin.studioRules';

const LEAD = { name: 'Dana Cole', agencyName: 'North Talent', workEmail: 'Dana@north.test', creatorsRange: '11-50', source: 'WEBSITE' };
let ip = 0;
const post = (body: object, token?: string) => {
  const r = request(app).post('/api/v1/agency/leads').set('X-Forwarded-For', `10.1.0.${ip}`);
  return (token ? r.set('Authorization', `Bearer ${token}`) : r).send(body);
};
const admin = (role: string, method: 'get' | 'patch' | 'put', path: string, body: object = {}) => {
  const r = request(app)[method](`/api/v1/admin${path}`).set('Authorization', `Bearer ${jwt.sign({ id: role, mfa: 1000 }, 'test-secret')}`);
  return method === 'get' ? r : r.send(body);
};
const leads = () => h.db.agencyLead.rows;
const studio = async (value: boolean) => {
  await h.db.businessRule.deleteMany({ where: { key: 'STUDIO_ENABLED' } });
  await h.db.businessRule.create({ data: { key: 'STUDIO_ENABLED', value } });
  clearBusinessRuleCache();
};

beforeEach(async () => {
  ip++;
  vi.clearAllMocks();
  h.sendEmail.mockResolvedValue(true);
  const db: any = makeDb();
  h.db = db;
  for (const t of ['adminUser', 'subscription', 'studioClient', 'studioProject', 'studioContract', 'studioFile']) db[t] = table(t);
  // "Paid" compares two columns. The fake knows neither column references nor NOT: every invoice here has 5000 paid.
  const invoices = table('studioInvoice');
  db.studioInvoice = {
    ...invoices, fields: { paidCents: 5000 },
    count: async ({ where: { NOT, ...where } }: any) =>
      (await invoices.count({ where })) - (NOT ? await invoices.count({ where: { ...where, OR: [NOT] } }) : 0),
  };
  db.agencyLead = table('agencyLead', () => ({ status: 'NEW' }));
  db.studioPayment = { aggregate: async () => ({ _sum: { amountCents: 5000, refundedCents: null } }) };
  for (const role of ['OWNER', 'ADMIN', 'SUPPORT', 'DEVELOPER']) {
    await db.user.create({ data: { id: role, email: `${role}@x.test`, role: 'ADMIN', deletedAt: null, suspendedAt: null } });
    await db.adminUser.create({ data: { id: `a-${role}`, email: `${role}@x.test`, role, removedAt: null, totpEnabledAt: new Date(1000) } });
  }
  await db.user.create({ data: { id: 'u1', email: 'u1@x.test', role: 'CREATOR', deletedAt: null, suspendedAt: null } });
  await studio(true);
});

describe('Studio switched on or off', () => {
  it('anybody can ask, and only hears yes or no', async () => {
    for (const on of [true, false]) {
      await studio(on);
      const r = await request(app).get('/api/v1/public/studio/status');
      expect([r.status, r.body.data, r.headers['cache-control']]).toEqual([200, { enabled: on }, 'public, max-age=60']);
    }
  });

  it('off: no lead is taken, also from a robot', async () => {
    await studio(false);
    for (const body of [LEAD, { ...LEAD, website: 'http://spam.test' }]) {
      const r = await post(body);
      expect([r.status, r.body.code]).toEqual([404, 'STUDIO_OFF']);
    }
    expect(leads()).toHaveLength(0);
    expect(h.sendEmail).not.toHaveBeenCalled();
  });
});

describe('sending a lead', () => {
  it('saves it with and without login and mails both', async () => {
    expect((await post(LEAD)).status).toBe(201);
    expect(leads()[0]).toMatchObject({ workEmail: 'dana@north.test', userId: null, message: '' });
    await vi.waitFor(() => expect(h.sendEmail).toHaveBeenCalledTimes(2));
    expect(h.sendEmail.mock.calls.map((c) => c[0].to).sort()).toEqual(['dana@north.test', 'hello@getmakora.app']);
    const confirmation = h.sendEmail.mock.calls.find((c) => c[0].to === 'dana@north.test')?.[0];
    expect(confirmation.text).not.toContain('Dana');
    await post({ ...LEAD, workEmail: 'b@north.test', source: 'SETTINGS' }, jwt.sign({ id: 'u1' }, 'test-secret'));
    expect(leads()[1].userId).toBe('u1');
  });

  it('answers the same but saves nothing when the hidden field is filled', async () => {
    const [bot, person] = [await post({ ...LEAD, website: 'http://spam.test' }), await post(LEAD)];
    expect([bot.status, bot.body]).toEqual([person.status, person.body]);
    expect(leads()).toHaveLength(1);
  });

  it('keeps the lead when the email fails, and confirms an address once a day', async () => {
    h.sendEmail.mockRejectedValue(new Error('down'));
    expect((await post(LEAD)).status).toBe(201);
    await post(LEAD);
    expect(leads()).toHaveLength(2);
    await vi.waitFor(() => expect(h.sendEmail).toHaveBeenCalledTimes(3));
  });

  it('refuses wrong input and too many tries', async () => {
    expect((await post({ ...LEAD, creatorsRange: '5' })).status).toBe(400);
    expect((await post({ ...LEAD, workEmail: 'no' })).status).toBe(400);
    let last = 0;
    for (let i = 0; i < 9; i++) last = (await post(LEAD)).status;
    expect(last).toBe(429);
  });
});

describe('admin', () => {
  it('is for Owner and Admin only', async () => {
    await post(LEAD);
    for (const path of ['/agency-leads', '/agency-leads.csv', '/studio/overview', '/studio/creators']) {
      for (const role of ['SUPPORT', 'DEVELOPER', 'u1']) expect((await admin(role, 'get', path)).status, `${role} ${path}`).toBe(403);
    }
    expect((await admin('SUPPORT', 'patch', `/agency-leads/${leads()[0].id}`, { status: 'WON' })).status).toBe(403);
    expect((await admin('OWNER', 'get', '/agency-leads?status=NEW')).body).toMatchObject({ data: [{ agencyName: 'North Talent' }], meta: { total: 1 } });
    expect((await admin('ADMIN', 'get', '/agency-leads?status=NOPE')).status).toBe(400);
  });

  it('changes the status and writes the audit log', async () => {
    await post(LEAD);
    const { id } = leads()[0];
    expect((await admin('ADMIN', 'patch', `/agency-leads/${id}`, { status: 'CONTACTED' })).body.data.status).toBe('CONTACTED');
    expect(h.db.auditLog.rows[0]).toMatchObject({ adminId: 'a-ADMIN', action: 'AGENCY_LEAD_STATUS', meta: { from: 'NEW', to: 'CONTACTED' } });
    expect((await admin('ADMIN', 'patch', '/agency-leads/nope', { status: 'WON' })).status).toBe(404);
  });

  it('exports a CSV that a spreadsheet cannot run', async () => {
    await post({ ...LEAD, agencyName: '=HYPERLINK("http://bad.test")', message: '+1' });
    const res = await admin('ADMIN', 'get', '/agency-leads.csv');
    expect(res.headers['content-type']).toContain('text/csv');
    expect(res.text).toContain(`"'=HYPERLINK(""http://bad.test"")"`);
    expect(res.text).toContain(`"'+1"`);
    expect(h.db.auditLog.rows.some((a: any) => a.action === 'AGENCY_LEAD_EXPORT')).toBe(true);
  });

  it('gives flat Studio numbers only', async () => {
    await h.db.subscription.create({ data: { userId: 'u1', tier: 'STUDIO', status: 'ACTIVE', periodEnd: null } });
    await h.db.studioClient.create({ data: { name: 'Private Person', archivedAt: null } });
    const invoice = { status: 'PAID', sentAt: new Date(), paidCents: 5000 };
    await h.db.studioInvoice.create({ data: { ...invoice, refundedCents: 0 } });
    await h.db.studioInvoice.create({ data: { ...invoice, refundedCents: 5000 } }); // given back in full: not paid
    const { data } = (await admin('OWNER', 'get', '/studio/overview')).body;
    expect(data).toMatchObject({ activeCreators: 1, clients: 1, invoicesSent: 2, invoicesPaid: 1, cardPaidCents: 5000, cardRefundedCents: 0 });
    for (const v of Object.values(data)) expect(['number', 'boolean']).toContain(typeof v);
  });
});

describe('Studio rules', () => {
  it('refuses values outside the limits', async () => {
    const edges: [string, number, number, number][] = [
      ['INVOICE_FEE_RATE', 0, 0.3, 0.31], ['CARD_FEE_RATE', 0, 0.1, 0.11], ['CARD_FEE_FIXED_CENTS', 0, 500, 501],
      ['STORAGE_GB', 1, 1000, 0], ['CONTRACT_EXPIRY_DAYS', 1, 365, 0], ['REQUEST_EXPIRY_HOURS', 1, 336, 337], ['FILE_KEEP_DAYS', 1, 30, 31],
      ['GRACE_DAYS', 0, 60, 1.5], ['RECORD_KEEP_YEARS', 7, 30, 6],
    ];
    for (const [key, min, max, wrong] of edges) {
      for (const ok of [min, max]) expect(() => assertStudioRule(`STUDIO_${key}`, ok), key).not.toThrow();
      for (const no of [wrong, '5', null, NaN]) expect(() => assertStudioRule(`STUDIO_${key}`, no), key).toThrow();
    }
    expect(() => assertStudioRule('STUDIO_ENABLED', 'true')).toThrow();
    expect(() => assertStudioRule('STUDIO_TRIAL_DAYS', 3)).toThrow(/Unknown/);
    expect((await admin('ADMIN', 'put', '/business-rules/STUDIO_STORAGE_GB', { value: 0 })).status).toBe(400);
  });
});
