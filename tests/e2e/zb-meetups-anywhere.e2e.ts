import { expect, it } from 'vitest';
import { clearBusinessRuleCache } from '../../src/lib/businessRules';
import { admin, api, bearer, client, HOUR, prisma, readyCreator, V1 } from './helpers';
import { buyPlus } from './plus';

const HOME = { lat: 38.9, lng: -77.03 };

it('Anywhere has no distance limit for meetups: 20, 90 and 2,000 mi away, nearest first', async () => {
  const a = await admin();
  const host = await readyCreator('host', { adminUser: a });
  await buyPlus(host);
  const add = async (title: string, lat: number, lng: number, hours: number) => {
    const r = await api().post(`${V1}/meetups`).set(bearer(host)).send({ title, placeText: 'Main square', lat, lng, startsAt: new Date(Date.now() + hours * HOUR).toISOString(), capacity: 6 });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    await api().patch(`${V1}/admin/meetups/${r.body.data.id}/approval`).set(bearer(a)).send({ approved: true });
    return r.body.data.id as string;
  };
  // The farthest starts first, so the order below is by distance and not by time.
  const far = await add('Canyon sunrise walk', 36.1234, -113.5678, 24);
  const mid = await add('Harbour photo walk', 40.2044, HOME.lng, 48);
  const near = await add('Old mill reel morning', 39.1901, HOME.lng, 72);
  await prisma.businessRule.update({ where: { key: 'PLUS_MAX_RADIUS_MI' }, data: { value: 100 } });
  clearBusinessRuleCache();

  const c = await client('roamer', HOME.lat, HOME.lng);
  const ask = async (extra: string) => (await api().get(`${V1}/meetups?lat=${HOME.lat}&lng=${HOME.lng}${extra}`).set(bearer(c))).body.data;
  const ids = (d: { items: { id: string }[] }) => d.items.map((x) => x.id);

  // Free: as before, near ones only and nothing readable.
  expect(await ask('&anywhere=true')).toEqual({ locked: true, count: 1, items: [{ locked: true }] });
  await buyPlus(c);

  const all = await ask('&anywhere=true');
  expect(ids(all)).toEqual([near, mid, far]);
  expect(all.items[2].distanceMi).toBeGreaterThan(1900);
  expect(JSON.stringify(all)).not.toMatch(/36\.1234|113\.5678/);

  // A distance, or nothing: within the cap and the soonest first, as before.
  expect(ids(await ask(''))).toEqual([mid, near]);
  expect(ids(await ask('&radiusMi=30'))).toEqual([near]);
  expect(ids(await ask('&radiusMi=12500'))).toEqual([mid, near]);
  expect(ids(await ask('&radiusMi=30&anywhere=true'))).toEqual([near]);
  expect(ids(await ask('&anywhere=false'))).toEqual([mid, near]);
});
