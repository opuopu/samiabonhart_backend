import { describe, expect, it } from 'vitest';
import { admin, api, bearer, client, readyCreator, V1 } from './helpers';
import { revenueCat } from './plus';

describe('journey h: RevenueCat webhook unlocks the 100 mi radius', () => {
  it('free user sees a locked teaser at 50 mi; Plus sees the creator; expiry locks it again', async () => {
    // About 50 miles north of the client.
    const far = await readyCreator('far', { lat: 39.62, lng: -77.03, adminUser: await admin() });
    const c = await client('explorer', 38.9, -77.03);
    const search = () => api().get(`${V1}/creators?lat=38.9&lng=-77.03&radiusMi=100`).set(bearer(c));

    let r = await search();
    expect(r.body.data).toMatchObject({ plus: false, radiusMi: 30, creators: [], teaserCount: 1 });
    expect(JSON.stringify(r.body.data.teasers)).not.toContain(far.id);
    expect((await api().get(`${V1}/creators/${far.id}`).set(bearer(c))).status).toBe(402);

    const purchase = { type: 'INITIAL_PURCHASE', app_user_id: c.id, product_id: 'makora_plus_monthly', period_type: 'TRIAL', store: 'APP_STORE', expiration_at_ms: Date.now() + 3 * 86_400_000 };
    expect((await revenueCat(purchase, 'Bearer wrong')).status).toBe(401);
    const id = `rc_fixed_${Date.now()}`;
    r = await revenueCat({ ...purchase, id });
    expect(r.body.data.result).toBe('updated');
    r = await revenueCat({ ...purchase, id });
    expect(r.body.data.result).toBe('duplicate');

    r = await api().get(`${V1}/plus/status`).set(bearer(c));
    expect(r.body.data).toMatchObject({ isPlus: true, status: 'TRIAL', trial: true, store: 'APPLE' });
    r = await search();
    expect(r.body.data).toMatchObject({ plus: true, radiusMi: 100, teasers: [] });
    expect(r.body.data.creators.map((x: { id: string }) => x.id)).toEqual([far.id]);
    expect(r.body.data.creators[0].distanceMi).toBeGreaterThan(30);
    expect((await api().get(`${V1}/creators/${far.id}`).set(bearer(c))).status).toBe(200);

    r = await revenueCat({ type: 'EXPIRATION', app_user_id: c.id, product_id: 'makora_plus_monthly', store: 'APP_STORE', expiration_at_ms: Date.now() - 1000 });
    expect(r.body.data.result).toBe('updated');
    r = await search();
    expect(r.body.data).toMatchObject({ plus: false, radiusMi: 30, creators: [] });
  });

  it('offer filters (mode, goal, price) must all match the same active offer', async () => {
    const maker = await readyCreator('multi', { goals: ['REEL'], mode: 'FORME', priceCents: 6000, adminUser: await admin() });
    let r = await api().post(`${V1}/offers`).set(bearer(maker)).send({ title: 'Teach business content', mode: 'TEACH', goals: ['BIZ'], durationMin: 90, priceCents: 15000 });
    expect(r.status).toBeLessThan(300);
    const c = await client('filterer', 38.9, -77.03);
    const ids = async (q: string) =>
      (await api().get(`${V1}/creators?lat=38.9&lng=-77.03&${q}`).set(bearer(c))).body.data.creators.map((x: { id: string }) => x.id);
    expect(await ids('mode=TEACH&goal=BIZ')).toEqual([maker.id]);
    expect(await ids('mode=FORME&goal=REEL&maxPriceCents=7000')).toEqual([maker.id]);
    expect(await ids('mode=TEACH&goal=REEL')).toEqual([]);
    expect(await ids('mode=TEACH&maxPriceCents=7000')).toEqual([]);
    expect(await ids('goal=BIZ&maxPriceCents=7000')).toEqual([]);
    // A switched-off offer does not count.
    await api().patch(`${V1}/offers/${maker.offerId}`).set(bearer(maker)).send({ active: false });
    expect(await ids('goal=REEL')).toEqual([]);
  });
});
