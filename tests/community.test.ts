import { beforeEach, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => {
  const d: any = {
    user: { findUnique: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
    meetup: { findUnique: vi.fn(), create: vi.fn() },
    meetupRsvp: { findUnique: vi.fn(), count: vi.fn(), create: vi.fn(), deleteMany: vi.fn() },
    meetupChatMessage: { findMany: vi.fn(), create: vi.fn() },
    strike: { findFirst: vi.fn() },
    block: { findMany: vi.fn().mockResolvedValue([]) },
    favorite: { findMany: vi.fn().mockResolvedValue([]) },
    invite: { findUnique: vi.fn(), findFirst: vi.fn(), create: vi.fn() },
    creditEntry: { findFirst: vi.fn(), createMany: vi.fn() },
    ledgerEntry: { createMany: vi.fn().mockResolvedValue({ count: 2 }) },
    $queryRaw: vi.fn(),
    $executeRaw: vi.fn(),
  };
  d.$transaction = vi.fn(async (fn: any) => fn(d));
  return d;
});
vi.mock('../src/lib/prisma', () => ({ prisma: db }));
vi.mock('../src/lib/plus', () => ({ isPlus: vi.fn() }));
vi.mock('../src/lib/businessRules', () => ({
  getBusinessRule: vi.fn(async (k: string) =>
    ({ MEETUP_CAPACITY_MIN: 2, MEETUP_CAPACITY_MAX: 100, MEETUP_CHAT_OPEN_DAYS: 7, FREE_MAX_RADIUS_MI: 30,
      PLUS_MAX_RADIUS_MI: 100, TEASER_MAX_COUNT: 2, INVITE_CREDIT_CENTS: 500, INVITE_NEW_USER_DAYS: 7 } as Record<string, number>)[k]),
}));

import { isPlus } from '../src/lib/plus';
import { createMeetup, listMeetups, rsvp, getMeetup } from '../src/modules/Meetup/meetup.service';
import { listChat, sendChat } from '../src/modules/MeetupChat/meetupChat.service';
import { getMyInvite, redeemInvite } from '../src/modules/Invite/invite.service';

const now = new Date('2026-06-01T12:00:00Z');
const future = new Date('2026-06-10T12:00:00Z');
const input = { title: 'Reel jam', placeText: 'Central Park', lat: 40.7812, lng: -73.9665, startsAt: future, capacity: 10 };

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(isPlus).mockResolvedValue(true);
  db.strike.findFirst.mockResolvedValue(null);
  db.block.findMany.mockResolvedValue([]);
  db.user.findUnique.mockResolvedValue({ idStatus: 'VERIFIED', role: 'CREATOR', blueCheck: true });
  db.meetup.create.mockImplementation(async ({ data }: any) => ({ id: 'm1', ...data }));
});

describe('meetup list', () => {
  const rows = [1, 2, 3].map((i) => ({ id: `m${i}`, title: `T${i}`, startsAt: future, placeText: 'Secret', capacity: 10, hostId: 'h', distanceM: 1609.344 * 2, going: 1 }));

  it('free user gets a locked preview: count + blurred items, no details', async () => {
    vi.mocked(isPlus).mockResolvedValue(false);
    db.$queryRaw.mockResolvedValue(rows);
    const r: any = await listMeetups('u', { lat: 1, lng: 1 }, now);
    expect(r.locked).toBe(true);
    expect(r.count).toBe(3);
    expect(r.items).toEqual([{ locked: true }, { locked: true }]);
    expect(JSON.stringify(r)).not.toContain('Secret');
  });

  it('Plus user gets the real list', async () => {
    db.$queryRaw.mockResolvedValue(rows);
    const r: any = await listMeetups('u', { lat: 1, lng: 1 }, now);
    expect(r.locked).toBe(false);
    expect(r.items[0]).toMatchObject({ id: 'm1', title: 'T1', distanceMi: 2 });
  });

  it('detail is Plus only and shows attendees as first name + photo', async () => {
    vi.mocked(isPlus).mockResolvedValue(false);
    await expect(getMeetup('u', 'm1')).rejects.toThrow('Plus');
    vi.mocked(isPlus).mockResolvedValue(true);
    db.meetup.findUnique.mockResolvedValue({
      id: 'm1', hostId: 'h', approved: true, host: { handle: 'h', displayName: 'Hana Lee', avatarUrl: 'a' },
      rsvps: [{ user: { id: 'x', displayName: 'Sam Smith', handle: 'sam', avatarUrl: 'p' } }],
    });
    const d: any = await getMeetup('u', 'm1');
    expect(d.attendees).toEqual([{ userId: 'x', firstName: 'Sam', photoUrl: 'p', displayName: 'Sam Smith', avatarUrl: 'p', handle: 'sam', isCreator: false, creatorId: null, following: false }]);
  });
});

describe('host rules', () => {
  it('creates an unapproved meetup with rounded location', async () => {
    const m: any = await createMeetup('h', input, now);
    expect(m.approved).toBe(false);
    expect(m.lat).toBe(40.78);
    expect(m.priceCents).toBe(0);
  });
  it('needs Plus', async () => {
    vi.mocked(isPlus).mockResolvedValue(false);
    await expect(createMeetup('h', input, now)).rejects.toThrow('Plus');
  });
  it('needs a verified creator', async () => {
    db.user.findUnique.mockResolvedValue({ idStatus: 'NONE', role: 'CREATOR' });
    await expect(createMeetup('h', input, now)).rejects.toThrow('verified creators');
    db.user.findUnique.mockResolvedValue({ idStatus: 'VERIFIED', role: 'CLIENT' });
    await expect(createMeetup('h', input, now)).rejects.toThrow('verified creators');
  });
  it('capacity must be 2-100', async () => {
    await expect(createMeetup('h', { ...input, capacity: 1 }, now)).rejects.toThrow('between 2 and 100');
    await expect(createMeetup('h', { ...input, capacity: 101 }, now)).rejects.toThrow('between 2 and 100');
  });
  it('blocks selling and contact details', async () => {
    await expect(createMeetup('h', { ...input, description: 'Tickets $20 at the door' }, now)).rejects.toThrow('sell');
    await expect(createMeetup('h', { ...input, description: 'text me on 555 123 4567' }, now)).rejects.toThrow('contact');
  });
});

describe('RSVP', () => {
  const m = { id: 'm1', hostId: 'h', approved: true, startsAt: future, capacity: 2 };
  beforeEach(() => {
    db.meetup.findUnique.mockResolvedValue(m);
    db.meetupRsvp.findUnique.mockResolvedValue(null);
    db.meetupRsvp.count.mockResolvedValue(0);
  });
  it('joins', async () => {
    await expect(rsvp('u', 'm1', now)).resolves.toMatchObject({ going: true });
    expect(db.meetupRsvp.create).toHaveBeenCalled();
  });
  it('needs Plus', async () => {
    vi.mocked(isPlus).mockResolvedValue(false);
    await expect(rsvp('u', 'm1', now)).rejects.toThrow('Plus');
  });
  it('needs verified ID', async () => {
    db.user.findUnique.mockResolvedValue({ idStatus: 'PENDING', role: 'CLIENT' });
    await expect(rsvp('u', 'm1', now)).rejects.toThrow('Verify your ID');
  });
  it('refuses when full', async () => {
    db.meetupRsvp.count.mockResolvedValue(2);
    await expect(rsvp('u', 'm1', now)).rejects.toThrow('full');
    expect(db.meetupRsvp.create).not.toHaveBeenCalled();
  });
  it('refuses unapproved, started and own meetups', async () => {
    db.meetup.findUnique.mockResolvedValue({ ...m, approved: false });
    await expect(rsvp('u', 'm1', now)).rejects.toThrow('not found');
    db.meetup.findUnique.mockResolvedValue({ ...m, startsAt: new Date('2026-05-01') });
    await expect(rsvp('u', 'm1', now)).rejects.toThrow('started');
    db.meetup.findUnique.mockResolvedValue(m);
    await expect(rsvp('h', 'm1', now)).rejects.toThrow('hosting');
  });
  it('joining twice does not add a second RSVP', async () => {
    db.meetupRsvp.findUnique.mockResolvedValue({});
    await expect(rsvp('u', 'm1', now)).resolves.toMatchObject({ alreadyJoined: true });
    expect(db.meetupRsvp.create).not.toHaveBeenCalled();
  });
});

describe('circle chat', () => {
  const m = { id: 'm1', hostId: 'h', approved: true, startsAt: future };
  beforeEach(() => {
    db.meetup.findUnique.mockResolvedValue(m);
    db.meetupRsvp.findUnique.mockResolvedValue({});
    db.meetupChatMessage.create.mockImplementation(async ({ data }: any) => ({ id: 'c1', ...data }));
    db.meetupChatMessage.findMany.mockResolvedValue([]);
  });
  it('attendee can send a clean message', async () => {
    const r: any = await sendChat('m1', 'u', 'See you there!', future);
    expect(r.sent).toBe(true);
  });
  it('non-attendee is refused', async () => {
    db.meetupRsvp.findUnique.mockResolvedValue(null);
    await expect(sendChat('m1', 'u', 'hi', future)).rejects.toThrow('going');
    await expect(listChat('m1', 'u', future)).rejects.toThrow('going');
  });
  it('is open up to 7 days after the meetup, closed after', async () => {
    const day6 = new Date(future.getTime() + 6 * 86400000);
    const day8 = new Date(future.getTime() + 8 * 86400000);
    expect((await sendChat('m1', 'u', 'thanks all', day6) as any).sent).toBe(true);
    await expect(sendChat('m1', 'u', 'late', day8)).rejects.toThrow('closed');
    expect((await listChat('m1', 'u', day8)).open).toBe(false);
  });
  it('blocks contact details and counts the attempt', async () => {
    for (const text of ['text me 555 123 4567', 'find me on instagram', 'visit www.mysite.com', 'me@mail.com']) {
      const r: any = await sendChat('m1', 'u', text, future);
      expect(r.sent).toBe(false);
    }
    expect(db.meetupChatMessage.create).not.toHaveBeenCalled();
    expect(db.user.update).toHaveBeenCalledTimes(4);
  });
});

describe('invite redeem', () => {
  beforeEach(() => {
    db.invite.findUnique.mockResolvedValue({ id: 'i1', code: 'ABCD2345', inviterId: 'inviter' });
    db.user.findUnique.mockResolvedValue({ createdAt: new Date('2026-05-30') });
    db.creditEntry.findFirst.mockResolvedValue(null);
  });
  it('my code comes with the credit that each of the two gets', async () => {
    db.invite.findFirst.mockResolvedValue({ code: 'ABCD2345' });
    expect(await getMyInvite('inviter')).toEqual({ code: 'ABCD2345', creditCents: 500 });
  });
  it('credits both users in cents and writes the ledger', async () => {
    await expect(redeemInvite('new', 'abcd2345', now)).resolves.toEqual({ creditCents: 500 });
    const rows = db.creditEntry.createMany.mock.calls[0][0].data;
    expect(rows.map((r: any) => [r.userId, r.amountCents])).toEqual([['new', 500], ['inviter', 500]]);
    expect(db.ledgerEntry.createMany).toHaveBeenCalled();
  });
  it('rejects self-invite', async () => {
    await expect(redeemInvite('inviter', 'ABCD2345', now)).rejects.toThrow('own invite');
  });
  it('rejects a second redeem', async () => {
    db.creditEntry.findFirst.mockResolvedValue({ id: 'x' });
    await expect(redeemInvite('new', 'ABCD2345', now)).rejects.toThrow('already');
    expect(db.creditEntry.createMany).not.toHaveBeenCalled();
  });
  it('rejects old accounts and unknown codes', async () => {
    db.user.findUnique.mockResolvedValue({ createdAt: new Date('2026-01-01') });
    await expect(redeemInvite('old', 'ABCD2345', now)).rejects.toThrow('new accounts');
    db.invite.findUnique.mockResolvedValue(null);
    await expect(redeemInvite('new', 'NOPE0000', now)).rejects.toThrow('not found');
  });
});
