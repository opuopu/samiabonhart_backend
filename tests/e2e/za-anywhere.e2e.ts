import { expect, it } from 'vitest';
import { clearBusinessRuleCache } from '../../src/lib/businessRules';
import { admin, api, bearer, client, prisma, readyCreator, V1 } from './helpers';
import { buyPlus } from './plus';

const HOME = { lat: 38.9, lng: -77.03 };

it('Anywhere has no distance limit: creators 20, 90 and 2,000 mi away, nearest first and in pages', async () => {
  const adminUser = await admin();
  const near = await readyCreator('near', { lat: 39.1901, lng: HOME.lng, adminUser });
  const mid = await readyCreator('mid', { lat: 40.2044, lng: HOME.lng, adminUser });
  const far = await readyCreator('far', { lat: 36.1234, lng: -113.5678, adminUser });
  // Featured goes first inside a radius, never ahead of someone nearer with Anywhere.
  await prisma.creatorProfile.update({ where: { id: far.profileId }, data: { featured: true } });
  // The cap on Plus distances does not touch Anywhere.
  await prisma.businessRule.update({ where: { key: 'PLUS_MAX_RADIUS_MI' }, data: { value: 100 } });
  clearBusinessRuleCache();

  const c = await client('roamer', HOME.lat, HOME.lng);
  const ask = async (extra: string, path = 'creators') => (await api().get(`${V1}/${path}?lat=${HOME.lat}&lng=${HOME.lng}${extra}`).set(bearer(c))).body.data;
  const ids = (d: { creators: { id: string }[] }) => d.creators.map((x) => x.id);

  // Free: as before, the rest stays locked.
  expect(await ask('&anywhere=true')).toMatchObject({ radiusMi: 30, total: 1, teaserCount: 2 });
  await buyPlus(c);

  const all = await ask('&anywhere=true');
  expect(all).toMatchObject({ radiusMi: null, total: 3, hasMore: false, teasers: [] });
  expect(ids(all)).toEqual([near.id, mid.id, far.id]);
  expect(all.creators[2].distanceMi).toBeGreaterThan(1900);
  expect(all.creators[2]).toMatchObject({ lat: 36.12, lng: -113.57 });
  expect(JSON.stringify(all)).not.toMatch(/36\.1234|113\.5678/);

  const first = await ask('&anywhere=true&limit=2');
  expect(first).toMatchObject({ total: 3, hasMore: true, page: 1 });
  expect(ids(first)).toEqual([near.id, mid.id]);
  const second = await ask('&anywhere=true&limit=2&page=2');
  expect(second).toMatchObject({ hasMore: false, page: 2 });
  expect(ids(second)).toEqual([far.id]);

  // Words, filters and the smart search go the same way.
  expect(ids(await ask('&anywhere=true&q=far', 'search'))).toEqual([far.id]);
  expect(await ask('&anywhere=true&minPriceCents=900000')).toMatchObject({ total: 0, hasMore: false, creators: [], emptyCity: false });
  const smart = await api().post(`${V1}/discovery/smart-search`).set(bearer(c)).send({ q: 'Maker', ...HOME, anywhere: true });
  expect(ids(smart.body.data)).toEqual([near.id, mid.id, far.id]);

  // An older app sends nothing, or a distance: as before.
  expect(ids(await ask(''))).toEqual([near.id]);
  const ring = await ask('&radiusMi=100&limit=1');
  expect(ring).toMatchObject({ radiusMi: 100, total: 2, hasMore: true });
  expect([...ids(ring), ...ids(await ask('&radiusMi=100&limit=1&page=2'))]).toEqual([near.id, mid.id]);
  expect(await ask('&radiusMi=900')).toMatchObject({ radiusMi: 100, total: 2 });
});
