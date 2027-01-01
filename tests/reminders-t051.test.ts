import { beforeEach, describe, expect, it, vi } from 'vitest';
import { makeDb, table } from './booking/fakes';

const h = vi.hoisted(() => ({ db: null as any }));
vi.mock('../src/lib/prisma', () => ({ prisma: new Proxy({}, { get: (_t, k) => h.db[k] }) }));
vi.mock('../src/lib/tell', () => ({ tell: vi.fn() }));
vi.mock('../src/lib/plus', () => ({ isPlus: vi.fn(async () => true) }));

import { clearBusinessRuleCache } from '../src/lib/businessRules';
import { tell } from '../src/lib/tell';
import { runMeetupReminders } from '../src/jobs/meetupJobs';
import { runPlusTrialReminders } from '../src/jobs/plusTrialJobs';
import { rsvp } from '../src/modules/Meetup/meetup.service';
import { trialMarks } from '../src/modules/Plus/plus.service';

const HOUR = 3_600_000;
const now = new Date('2026-12-13T12:00:00Z');
const inH = (h: number) => new Date(now.getTime() + h * HOUR);
const calls = () => vi.mocked(tell).mock.calls;

beforeEach(() => {
  h.db = makeDb();
  h.db.subscription = table('subscription', () => ({ reminderAt: null }));
  h.db.meetup = table('meetup', () => ({ cancelledAt: null, reminderAt: null, approved: true, priceCents: 0, capacity: 10 }));
  h.db.meetupRsvp = table('meetupRsvp', () => ({ paymentStatus: 'FREE', amountCents: 0 }));
  clearBusinessRuleCache();
  vi.mocked(tell).mockClear();
});

describe('Plus trial ending reminder', () => {
  it('reminds a store trial ending within 24h once, never COMP or far-off trials', async () => {
    await h.db.subscription.create({ data: { id: 's1', userId: 'u1', status: 'TRIAL', store: 'APPLE', periodEnd: inH(20) } });
    await h.db.subscription.create({ data: { id: 's2', userId: 'u2', status: 'TRIAL', store: 'GOOGLE', periodEnd: inH(30) } });
    await h.db.subscription.create({ data: { id: 's3', userId: 'u3', status: 'TRIAL', store: 'COMP', periodEnd: inH(5) } });
    await h.db.subscription.create({ data: { id: 's4', userId: 'u4', status: 'ACTIVE', store: 'APPLE', periodEnd: inH(5) } });

    expect(await runPlusTrialReminders(now)).toBe(1);
    expect(calls()).toHaveLength(1);
    expect(calls()[0].slice(0, 2)).toEqual(['u1', 'plus.trial_ending']);
    expect(calls()[0][3]).toBe('Your Makora Plus trial ends tomorrow');

    expect(await runPlusTrialReminders(new Date(now.getTime() + HOUR))).toBe(0);
    expect(calls()).toHaveLength(1);
  });

  it('names the plan of the trial', async () => {
    await h.db.subscription.create({ data: { id: 's1', userId: 'u1', tier: 'STUDIO', status: 'TRIAL', store: 'APPLE', periodEnd: inH(20) } });
    expect(await runPlusTrialReminders(now)).toBe(1);
    expect(calls()[0].slice(3)).toEqual([
      'Your Makora Studio trial ends tomorrow', 'Your Makora Studio trial ends tomorrow. Your plan starts after that unless you cancel it in your app store settings.',
    ]);
  });

  it('a new trial clears the guard; a paid renewal marks the conversion', () => {
    expect(trialMarks(null, { status: 'TRIAL', trial: true }, now)).toEqual({ trialStartedAt: now, trialConvertedAt: null, reminderAt: null });
    expect(trialMarks({ trial: true }, { status: 'TRIAL', trial: true }, now)).toEqual({});
    expect(trialMarks({ trial: true }, { status: 'ACTIVE', trial: false }, now)).toEqual({ trialConvertedAt: now });
    expect(trialMarks({ trial: true }, { status: 'EXPIRED', trial: false }, now)).toEqual({});
  });
});

describe('Meetup RSVP and reminder', () => {
  beforeEach(async () => {
    await h.db.user.create({ data: { id: 'host', email: 'h@x.io', handle: 'host', displayName: 'Hana Host', idStatus: 'VERIFIED', role: 'CREATOR', blueCheck: false } });
    await h.db.user.create({ data: { id: 'guest', email: 'g@x.io', handle: 'guest', displayName: 'Gus Guest', idStatus: 'VERIFIED', role: 'CLIENT', blueCheck: false } });
  });

  it('tells the host (push only) when someone RSVPs, not again on a repeat RSVP', async () => {
    await h.db.meetup.create({ data: { id: 'm1', hostId: 'host', title: 'Golden hour walk', placeText: 'Park', startsAt: inH(48) } });
    await rsvp('guest', 'm1', now);
    await new Promise((r) => setTimeout(r, 0));
    expect(calls()).toHaveLength(1);
    const [to, type, payload, , body, ch] = calls()[0];
    expect([to, type]).toEqual(['host', 'meetup.rsvp']);
    expect(payload).toEqual({ meetupId: 'm1', userId: 'guest' });
    expect(body).toBe('Gus is going to Golden hour walk.');
    expect(ch).toEqual({ email: false });

    const again = await rsvp('guest', 'm1', now);
    expect(again).toMatchObject({ going: true, alreadyJoined: true });
    expect(calls()).toHaveLength(1);
  });

  it('reminds the host and every attendee going once, MEETUP_REMINDER_HOURS (2) before the start', async () => {
    await h.db.meetup.create({ data: { id: 'soon', hostId: 'host', title: 'Soon', placeText: 'Cafe', startsAt: inH(1.5) } });
    await h.db.meetup.create({ data: { id: 'later', hostId: 'host', title: 'Later', placeText: 'Cafe', startsAt: inH(5) } });
    await h.db.meetup.create({ data: { id: 'off', hostId: 'host', title: 'Off', placeText: 'Cafe', startsAt: inH(1), cancelledAt: now } });
    await h.db.meetupRsvp.create({ data: { meetupId: 'soon', userId: 'guest' } });
    await h.db.meetupRsvp.create({ data: { meetupId: 'soon', userId: 'paid', paymentStatus: 'PAID' } });
    await h.db.meetupRsvp.create({ data: { meetupId: 'soon', userId: 'unpaid', paymentStatus: 'PENDING' } });
    await h.db.meetupRsvp.create({ data: { meetupId: 'soon', userId: 'gone', paymentStatus: 'REFUNDED' } });

    expect(await runMeetupReminders(now)).toBe(3);
    expect(calls().map((c) => c[0]).sort()).toEqual(['guest', 'host', 'paid']);
    expect(calls().every((c) => c[1] === 'meetup.reminder')).toBe(true);

    expect(await runMeetupReminders(new Date(now.getTime() + 10 * 60_000))).toBe(0);
    expect(calls()).toHaveLength(3);
  });
});
