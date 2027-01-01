import { describe, expect, it } from 'vitest';
import { freeStarts, TFreeInput } from '../src/modules/Studio/studioBooking.times';

const NY = 'America/New_York';
const all = (start: string, end: string) => Object.fromEntries(['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'].map((d) => [d, [{ start, end }]]));
const free = (q: Partial<TFreeInput>) =>
  freeStarts({ availability: { timezone: NY, weekly: all('09:00', '12:00') }, vacationUntil: null, day: '2027-02-10', timeZone: NY, durationMin: 60, busy: [], now: new Date('2027-01-01T00:00:00Z'), ...q })
    .map((t) => new Date(t).toISOString().slice(5, 16));
const at = (s: string) => Date.parse(s);

describe('free times for the booking link', () => {
  it('fits the whole service and misses what is already there', () => {
    expect(free({})).toEqual(['02-10T14:00', '02-10T14:30', '02-10T15:00', '02-10T15:30', '02-10T16:00']);
    expect(free({ durationMin: 200 })).toEqual([]);
    expect(free({ busy: [[at('2027-02-10T15:00:00Z'), at('2027-02-10T15:30:00Z')]] })).toEqual(['02-10T14:00', '02-10T15:30', '02-10T16:00']);
  });

  it('nothing in the past or during a vacation', () => {
    expect(free({ now: new Date('2027-02-10T15:00:00Z') })).toEqual(['02-10T15:30', '02-10T16:00']);
    expect(free({ vacationUntil: new Date('2027-02-10T15:30:00Z') })).toEqual(['02-10T15:30', '02-10T16:00']);
    expect(free({ vacationUntil: new Date('2027-02-11T05:00:00Z') })).toEqual([]);
  });

  it('spring: the hour that does not exist is never offered', () => {
    // March 14, 2027: 02:00 becomes 03:00 (07:00 UTC).
    const q = { day: '2027-03-14', durationMin: 30 };
    expect(free({ ...q, availability: { timezone: NY, weekly: all('01:00', '04:00') } })).toEqual(['03-14T06:00', '03-14T06:30', '03-14T07:00', '03-14T07:30']);
    expect(free({ ...q, availability: { timezone: NY, weekly: all('02:00', '04:00') } })).toEqual(['03-14T07:00', '03-14T07:30']);
    expect(free({ ...q, durationMin: 60 })[0]).toBe('03-14T13:00'); // 09:00 is an hour earlier in UTC from now on
  });

  it('autumn: a service keeps its real length over the hour that comes twice', () => {
    // November 7, 2027: 02:00 becomes 01:00 (06:00 UTC).
    const q = { day: '2027-11-07', availability: { timezone: NY, weekly: all('00:00', '03:00') } };
    expect(free({ ...q, durationMin: 240 })).toEqual(['11-07T04:00']);
    expect(free({ ...q, durationMin: 241 })).toEqual([]);
  });

  it('weekly hours in another zone than the page, and hours over midnight', () => {
    const la = { timezone: 'America/Los_Angeles', weekly: all('20:00', '22:00') };
    // 23:00 on the 10th in New York is 20:00 in Los Angeles; the day in New York ends an hour later.
    expect(free({ availability: la })).toEqual(['02-10T05:00', '02-11T04:00', '02-11T04:30']);
    expect(free({ availability: { timezone: NY, weekly: all('00:00', '24:00') }, durationMin: 1440 })).toHaveLength(48);
  });

  it('no hours, or broken ones, mean no times', () => {
    for (const availability of [null, {}, { weekly: { wed: [{ start: '12:00', end: '09:00' }, { start: 'x', end: '10:00' }] } }]) expect(free({ availability })).toEqual([]);
  });
});
