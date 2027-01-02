import { describe, expect, it } from 'vitest';
import { GOALS, goalsOf } from '../../src/modules/Offer/offer.goals';
import { admin, api, bearer, client, prisma, readyCreator, V1 } from './helpers';

describe('journey r: clients find creators by goal', () => {
  it('finds creators who never chose a goal, respects chosen ones, and stays empty for a goal nobody offers', async () => {
    const maker = await readyCreator('goals', { goals: [], priceCents: 6000, adminUser: await admin() });
    const c = await client('goalseeker');
    const found = async (goal: string) => (await api().get(`${V1}/creators?lat=38.9&lng=-77.03&goal=${goal}`).set(bearer(c))).body.data.creators.length;
    const all = async () => {
      const out: string[] = [];
      for (const g of GOALS) if (await found(g)) out.push(g);
      return out;
    };
    const row = { where: { id: maker.offerId } };
    // Every file starts without genres.
    const genres = await Promise.all([
      prisma.genre.create({ data: { name: 'Dance and trends', synonyms: ['dancing', 'trend', 'viral', 'transition'] } }),
      prisma.genre.create({ data: { name: 'Business and brands', synonyms: ['brand', 'small business', 'ugc'] } }),
      prisma.genre.create({ data: { name: 'Food and drink', synonyms: ['restaurant', 'recipe'] } }),
    ]);
    const genre = (name: string) => genres.filter((g) => g.name === name);

    // The database answers the same as the rule the form uses.
    const cases: { title: string; description?: string; skills: string[]; genre?: string; goals: string[] }[] = [
      { title: 'Quick session', skills: [], goals: ['PHOTO', 'REEL'] },
      { title: 'Quick session', skills: ['Photos for the feed', 'Video editing'], goals: ['PHOTO', 'EDIT'] },
      { title: 'Quick session', skills: ['Going viral', 'UGC for brands'], goals: ['VIRAL', 'BIZ'] },
      { title: 'Quick session', skills: ['Event coverage'], genre: 'Dance and trends', goals: ['PHOTO', 'REEL', 'TREND', 'VIRAL'] },
      { title: 'Quick session', skills: ['Reels and TikToks'], genre: 'Business and brands', goals: ['REEL', 'BIZ'] },
      { title: 'Lunch menu reel', description: 'Picnic included', skills: ['Photos for the feed'], goals: ['REEL'] },
    ];
    for (const k of cases) {
      await prisma.offer.update({ ...row, data: { title: k.title, description: k.description ?? null, goals: [] } });
      await prisma.creatorProfile.update({ where: { id: maker.profileId }, data: { skills: k.skills, genres: { deleteMany: {}, create: genre(k.genre ?? 'Food and drink').map((g) => ({ genreId: g.id })) } } });
      expect(goalsOf({ title: k.title, description: k.description }, { skills: k.skills, genres: genre(k.genre ?? 'Food and drink') })).toEqual(k.goals);
      expect(await all()).toEqual(k.goals);
      const hint = await api().get(`${V1}/offers/goal-hints`).query({ title: k.title, description: k.description ?? '' }).set(bearer(maker));
      expect(hint.body.data.goals).toEqual(k.goals);
    }

    // Chosen in the form: only these count, also with a price.
    const saved = await api().patch(`${V1}/offers/${maker.offerId}`).set(bearer(maker)).send({ goals: ['EDIT'] });
    expect(saved.body.data.goals).toEqual(['EDIT']);
    expect(await all()).toEqual(['EDIT']);
    expect(await found('EDIT&maxPriceCents=5000')).toBe(0);
    // A new price keeps the chosen goals.
    await api().patch(`${V1}/offers/${maker.offerId}`).set(bearer(maker)).send({ priceCents: 7000 });
    expect(await all()).toEqual(['EDIT']);

    const none = (await api().get(`${V1}/creators?lat=38.9&lng=-77.03&goal=TREND`).set(bearer(c))).body.data;
    expect(none).toMatchObject({ creators: [], teasers: [], teaserCount: 0, emptyCity: false });
  });
});
