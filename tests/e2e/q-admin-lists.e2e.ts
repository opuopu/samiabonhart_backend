import { beforeAll, describe, expect, it } from 'vitest';
import { BUSINESS_RULE_DEFAULTS } from '../../src/lib/businessRuleKeys';
import { admin, api, bearer, bookWithCard, client, HOUR, prisma, readyCreator, TCreator, TUser, V1 } from './helpers';

let boss: TUser;
let maker: TCreator;
let ann: TUser;
const get = (path: string, as: TUser = boss) => api().get(`${V1}/admin${path}`).set(bearer(as));

beforeAll(async () => {
  boss = await admin();
  maker = await readyCreator('mona', { adminUser: boss });
  ann = await client('ann');
  await prisma.user.update({ where: { id: ann.id }, data: { displayName: 'Annika Holm', handle: 'annika.h' } });
  await prisma.creatorProfile.update({ where: { id: maker.profileId }, data: { displayName: 'Lumen Studio' } });
});

describe('business rules', () => {
  const KEY = 'STUDIO_STORAGE_GB';
  const rule = async () => (await get('/business-rules')).body.data.find((r: { key: string }) => r.key === KEY);
  const text = BUSINESS_RULE_DEFAULTS[KEY].note;

  it('the reason goes to the audit log, the description stays', async () => {
    const r = await api().put(`${V1}/admin/business-rules/${KEY}`).set(bearer(boss)).send({ value: 12, note: 'More room for video' });
    expect([r.status, r.body.data.value, r.body.data.note]).toEqual([200, 12, text]);
    expect((await prisma.businessRule.findUniqueOrThrow({ where: { key: KEY } })).note).toBe(text);
    expect(await rule()).toMatchObject({ value: 12, note: text });
    const log = await prisma.auditLog.findFirstOrThrow({ where: { action: 'RULE_UPDATE', target: `rule:${KEY}` } });
    expect(log.meta).toEqual({ value: 12, note: 'More room for video' });
  });

  it('a description that was replaced before is shown right again', async () => {
    await prisma.businessRule.update({ where: { key: KEY }, data: { note: 'Asked by support' } });
    expect((await rule()).note).toBe(text);
  });
});

describe('search in lists', () => {
  it('bookings: number, client and creator, together with the other filters', async () => {
    const b = await bookWithCard(ann, maker.offerId, new Date(Date.now() + 72 * HOUR));
    const ben = await client('ben');
    await prisma.user.update({ where: { id: ben.id }, data: { displayName: 'Ben Ode' } });
    const c = await bookWithCard(ben, maker.offerId, new Date(Date.now() + 96 * HOUR));
    const find = async (q: string, more = '') => {
      const r = await get(`/bookings?q=${encodeURIComponent(q)}${more}`);
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      expect(r.body.meta.total).toBe(r.body.data.length);
      return r.body.data.map((x: { id: string }) => x.id).sort();
    };
    for (const q of ['annika', 'HOLM', '@annika.h', b.id, b.id.slice(0, 8), `#${b.id.slice(0, 8).toUpperCase()}`]) expect(await find(q), q).toEqual([b.id]);
    expect(await find('lumen')).toEqual([b.id, c.id].sort());
    expect(await find('lumen', `&clientId=${ben.id}`)).toEqual([c.id]);
    expect(await find('annika', '&status=CANCELLED_BY_CLIENT')).toEqual([]);
    expect(await find('nobody here')).toEqual([]);
    expect(await find(' ')).toHaveLength(2);
    expect((await get('/bookings?q=annika', ann)).status).toBe(403);
    expect((await api().get(`${V1}/admin/bookings?q=annika`)).status).toBe(401);
  });

  it('offers take q and the older search', async () => {
    await prisma.offer.update({ where: { id: maker.offerId }, data: { kind: 'CUSTOM' } });
    for (const key of ['q', 'search']) {
      expect((await get(`/offers?${key}=lumen`)).body.meta.total, key).toBeGreaterThan(0);
      expect((await get(`/offers?${key}=nobodyhere`)).body.meta.total, key).toBe(0);
    }
  });
});

describe('audit log', () => {
  it('opening the lists of codes and requests writes nothing', async () => {
    const before = await prisma.auditLog.count();
    for (const path of ['/creator-codes', '/creator-codes?q=ann', '/creator-access-requests']) expect((await get(path)).status, path).toBe(200);
    expect(await prisma.auditLog.count()).toBe(before);
  });
});
