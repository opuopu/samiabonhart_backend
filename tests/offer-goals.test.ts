import { describe, expect, it } from 'vitest';
import { goalsOf } from '../src/modules/Offer/offer.goals';
import { goalHints, OfferValidation } from '../src/modules/Offer/offer.validation';

const nobody = { skills: [], genres: [] };
const session = { title: 'Quick session', goals: [] };
const withSkills = (...skills: string[]) => ({ skills, genres: [] });

describe('goals of an offer', () => {
  it('chosen goals are the only ones that count', () => {
    expect(goalsOf({ title: 'Reel and photos', goals: ['BIZ'] }, withSkills('Video editing'))).toEqual(['BIZ']);
  });
  it('a plain session of a creator with no skills is good for photos and reels', () => {
    expect(goalsOf(session, nobody)).toEqual(['PHOTO', 'REEL']);
    expect(goalsOf({ ...session, format: 'VIDEO' }, nobody)).toEqual([]);
  });
  it('every skill of the app maps to its goal', () => {
    const map = {
      'Photos for the feed': ['PHOTO'],
      'Reels and TikToks': ['REEL'],
      'Trend and transition coaching': ['TREND'],
      'Video editing': ['EDIT'],
      'Going viral': ['VIRAL'],
      'Hooks and scripts': ['VIRAL'],
      'UGC for brands': ['BIZ'],
      'Content for small business': ['BIZ'],
      'Styling and direction': ['PHOTO', 'REEL'],
      'Event coverage': ['PHOTO', 'REEL'],
    };
    for (const [skill, goals] of Object.entries(map)) expect([skill, goalsOf(session, withSkills(skill))]).toEqual([skill, goals]);
  });
  it('genres add trend, viral and business, never more', () => {
    const genre = (name: string, ...synonyms: string[]) => ({ skills: [], genres: [{ name, synonyms }] });
    expect(goalsOf(session, genre('Dance and trends', 'viral', 'transition'))).toEqual(['PHOTO', 'REEL', 'TREND', 'VIRAL']);
    expect(goalsOf(session, genre('Business and brands', 'ugc'))).toEqual(['PHOTO', 'REEL', 'BIZ']);
    expect(goalsOf(session, genre('Food and drink', 'restaurant', 'bar'))).toEqual(['PHOTO', 'REEL']);
  });
  it('the words of an offer go before the skills', () => {
    expect(goalsOf({ title: 'Lunch menu reel', description: 'One short clip' }, withSkills('Photos for the feed'))).toEqual(['REEL']);
    expect(goalsOf({ title: 'I edit your clips' }, nobody)).toEqual(['REEL', 'EDIT']);
  });
  it('matches whole words only', () => {
    expect(goalsOf({ title: 'Picnic for trendsetters' }, nobody)).toEqual(['TREND']);
    expect(goalsOf({ title: 'Picnic' }, withSkills('Video editing'))).toEqual(['EDIT']);
  });
});

describe('goals on the offer form', () => {
  const own = { kind: 'CUSTOM', title: 'Lunch reel', description: 'One reel', durationMin: 30, format: 'IN_PERSON', priceCents: 2500 };
  const ok = (body: object) => OfferValidation.create.safeParse({ body }).success;
  it('own offers and sessions take known goals, each one once', () => {
    expect([ok(own), ok({ ...own, goals: ['REEL'] }), ok({ ...own, goals: ['NOPE'] }), ok({ ...own, goals: ['REEL', 'REEL'] })]).toEqual([true, true, false, false]);
  });
  it('the hint takes an empty form', () => {
    expect(goalHints.parse({})).toEqual({ title: '', description: '' });
  });
});
