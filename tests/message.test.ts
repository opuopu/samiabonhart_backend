import { beforeEach, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({
  booking: { findUnique: vi.fn(), findMany: vi.fn() },
  conversation: { findMany: vi.fn() },
  block: { findFirst: vi.fn() },
  message: { create: vi.fn(), count: vi.fn(), findMany: vi.fn(), findFirst: vi.fn() },
  user: { update: vi.fn() },
}));
vi.mock('../src/lib/prisma', () => ({ prisma: db }));
vi.mock('../src/lib/plus', () => ({ isPlus: vi.fn().mockResolvedValue(false) }));
vi.mock('../src/lib/notify', () => ({ notify: vi.fn().mockResolvedValue(null) }));

import { isPlus } from '../src/lib/plus';
import { listInbox, listMessages, sendMessage } from '../src/modules/Message/message.service';

const booking = (status: string) => ({
  id: 'b1', status, clientId: 'client',
  offerTitle: 'Reel shoot',
  client: { id: 'client', displayName: 'Cli', handle: 'cli', avatarUrl: null, creator: null },
  creator: {
    userId: 'creator',
    user: { id: 'creator', displayName: null, handle: 'cre', avatarUrl: 'a.png', creator: { displayName: 'Cree' } },
  },
});

beforeEach(() => {
  vi.clearAllMocks();
  db.booking.findUnique.mockResolvedValue(booking('ACCEPTED'));
  db.block.findFirst.mockResolvedValue(null);
  db.message.create.mockImplementation(async ({ data }) => ({ id: 'm1', ...data }));
  vi.mocked(isPlus).mockResolvedValue(false);
});

describe('sendMessage', () => {
  it('stores a clean message', async () => {
    const r = await sendMessage('b1', 'client', 'See you at 10:30');
    expect(r.sent).toBe(true);
    expect(db.message.create).toHaveBeenCalledTimes(1);
  });

  it('does not store a blocked message and counts the attempt', async () => {
    const r = await sendMessage('b1', 'client', 'text me on 555 123 4567');
    expect(r.sent).toBe(false);
    expect(db.message.create).not.toHaveBeenCalled();
    expect(db.user.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'client' }, data: { violationCount: { increment: 1 } },
    }));
  });

  it('rejects a blocked user (either direction)', async () => {
    db.block.findFirst.mockResolvedValue({ blockerId: 'creator' });
    await expect(sendMessage('b1', 'client', 'hello')).rejects.toThrow('cannot message');
    expect(db.message.create).not.toHaveBeenCalled();
  });

  it('rejects someone outside the booking', async () => {
    await expect(sendMessage('b1', 'stranger', 'hello')).rejects.toThrow('not part');
  });

  it('pre-trip messages need Plus', async () => {
    db.booking.findUnique.mockResolvedValue(booking('REQUESTED'));
    await expect(sendMessage('b1', 'client', 'hello')).rejects.toThrow('opens when');
    vi.mocked(isPlus).mockResolvedValue(true);
    expect((await sendMessage('b1', 'client', 'hello')).sent).toBe(true);
  });

  it('closed chat rejects messages', async () => {
    db.booking.findUnique.mockResolvedValue(booking('CANCELLED_BY_CLIENT'));
    await expect(sendMessage('b1', 'client', 'hello')).rejects.toThrow('closed');
  });
});

describe('counterpart', () => {
  it('inbox rows carry the other person, offer title and status', async () => {
    db.booking.findMany.mockResolvedValue([{ ...booking('ACCEPTED'), messages: [], chatOffers: [] }]);
    db.conversation.findMany.mockResolvedValue([]);
    db.message.count.mockResolvedValue(0);
    const [row] = await listInbox('client') as any[];
    expect(row.counterpart).toEqual({ userId: 'creator', displayName: 'Cree', handle: 'cre', avatarUrl: 'a.png' });
    expect(row.offerTitle).toBe('Reel shoot');
    expect(row.status).toBe('ACCEPTED');
    const [asCreator] = await listInbox('creator') as any[];
    expect(asCreator.counterpart.userId).toBe('client');
    expect(JSON.stringify(row)).not.toMatch(/email|phone|place/i);
  });

  it('a chat that only holds an offer is listed, newest first', async () => {
    const old = { id: 'm0', body: 'Hi', createdAt: new Date('2026-12-01T10:00:00Z') };
    const offer = { title: 'Short reel', status: 'OPEN', createdAt: new Date('2026-12-05T10:00:00Z') };
    db.booking.findMany.mockResolvedValue([{ ...booking('RELEASED'), messages: [old], chatOffers: [] }, { ...booking('RELEASED'), id: 'b2', messages: [], chatOffers: [offer] }]);
    db.conversation.findMany.mockResolvedValue([]);
    db.message.count.mockResolvedValue(0);
    const rows = await listInbox('client') as any[];
    expect(rows.map((r) => r.bookingId)).toEqual(['b2', 'b1']);
    expect(rows[0]).toMatchObject({ lastMessage: null, lastOffer: offer });
    expect(db.booking.findMany.mock.calls[0][0].where.AND).toEqual([{ OR: [{ messages: { some: {} } }, { chatOffers: { some: {} } }] }]);
  });

  it('thread detail includes counterpart', async () => {
    db.message.findMany.mockResolvedValue([]);
    db.message.findFirst.mockResolvedValue(null);
    const r = await listMessages('b1', 'creator', { limit: 20 });
    expect(r.counterpart.handle).toBe('cli');
    expect(r.offerTitle).toBe('Reel shoot');
  });
});
