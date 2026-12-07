import { beforeEach, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({
  booking: { findUnique: vi.fn() },
  block: { findFirst: vi.fn() },
  message: { create: vi.fn(), updateMany: vi.fn(), count: vi.fn(), findFirst: vi.fn(), findMany: vi.fn() },
  user: { update: vi.fn() },
  conversation: { findUnique: vi.fn(), upsert: vi.fn() },
  creatorProfile: { findUnique: vi.fn(), update: vi.fn() },
  review: { findUnique: vi.fn(), create: vi.fn(), update: vi.fn() },
  report: { create: vi.fn() },
  $transaction: vi.fn(),
}));
vi.mock('../src/lib/prisma', () => ({ prisma: db }));
vi.mock('../src/lib/plus', () => ({ isPlus: vi.fn().mockResolvedValue(true) }));
vi.mock('../src/lib/notify', () => ({ notify: vi.fn().mockResolvedValue(null) }));
vi.mock('../src/modules/Trusted/trusted.service', () => ({ refreshTrusted: vi.fn() }));

import { isPlus } from '../src/lib/plus';
import * as M from '../src/modules/Message/message.service';
import { ReviewService } from '../src/modules/Review/review.service';
import { ReportService } from '../src/modules/Report/report.service';

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(isPlus).mockResolvedValue(true);
  db.block.findFirst.mockResolvedValue(null);
  db.$transaction.mockImplementation(async (fn) => fn(db));
  db.message.create.mockImplementation(async ({ data }) => ({ id: 'm1', ...data }));
  db.conversation.findUnique.mockResolvedValue({ id: 'c1', clientId: 'client', client: { id: 'client', displayName: null, handle: 'cli', avatarUrl: null, creator: null }, creator: { userId: 'creator', user: { id: 'creator', displayName: null, handle: 'cre', avatarUrl: null, creator: null } } });
});

describe('read receipts use Message.readAt', () => {
  it('marks only the other side unread messages', async () => {
    db.booking.findUnique.mockResolvedValue({ id: 'b1', status: 'ACCEPTED', clientId: 'client', offer: { title: 'T' }, client: { id: 'client', displayName: null, handle: 'cli', avatarUrl: null, creator: null }, creator: { userId: 'creator', user: { id: 'creator', displayName: null, handle: 'cre', avatarUrl: null, creator: null } } });
    await M.markThreadRead('b1', 'client');
    expect(db.message.updateMany).toHaveBeenCalledWith({
      where: { bookingId: 'b1', senderId: { not: 'client' }, readAt: null },
      data: { readAt: expect.any(Date) },
    });
  });
});

describe('conversations', () => {
  it('start needs Plus', async () => {
    vi.mocked(isPlus).mockResolvedValue(false);
    await expect(M.startConversation('client', 'cp1')).rejects.toThrow('Plus');
  });

  it('start fails when blocked', async () => {
    db.creatorProfile.findUnique.mockResolvedValue({ id: 'cp1', userId: 'creator', status: 'APPROVED' });
    db.block.findFirst.mockResolvedValue({ blockerId: 'creator' });
    await expect(M.startConversation('client', 'cp1')).rejects.toThrow('cannot message');
  });

  it('start upserts for an approved creator', async () => {
    db.creatorProfile.findUnique.mockResolvedValue({ id: 'cp1', userId: 'creator', status: 'APPROVED' });
    db.conversation.upsert.mockResolvedValue({ id: 'c1' });
    expect(await M.startConversation('client', 'cp1')).toEqual({ id: 'c1' });
  });

  it('send stores a clean message and blocks contact details', async () => {
    expect((await M.sendConversationMessage('c1', 'client', 'Are you free Saturday?')).sent).toBe(true);
    expect(db.message.create).toHaveBeenCalledWith({ data: { conversationId: 'c1', senderId: 'client', body: 'Are you free Saturday?' } });
    db.message.create.mockClear();
    const r = await M.sendConversationMessage('c1', 'client', 'text me on 555 123 4567');
    expect(r.sent).toBe(false);
    expect(db.message.create).not.toHaveBeenCalled();
    expect(db.user.update).toHaveBeenCalled();
  });

  it('send rejects strangers and blocked pairs', async () => {
    await expect(M.sendConversationMessage('c1', 'stranger', 'hi')).rejects.toThrow('not part');
    db.block.findFirst.mockResolvedValue({ blockerId: 'client' });
    await expect(M.sendConversationMessage('c1', 'creator', 'hi')).rejects.toThrow('cannot message');
  });

  it('read stamps readAt on the other side', async () => {
    await M.markConversationRead('c1', 'creator');
    expect(db.message.updateMany).toHaveBeenCalledWith({
      where: { conversationId: 'c1', senderId: { not: 'creator' }, readAt: null },
      data: { readAt: expect.any(Date) },
    });
  });
});

describe('reviews on both sides', () => {
  const booking = { id: 'b1', clientId: 'client', creatorId: 'cp1', status: 'RELEASED' };
  beforeEach(() => {
    db.booking.findUnique.mockResolvedValue(booking);
    db.creatorProfile.findUnique.mockResolvedValue({ userId: 'creator' });
    db.review.findUnique.mockResolvedValue(null);
    db.review.create.mockImplementation(async ({ data }) => ({ id: 'r1', ...data }));
  });
  const input = { bookingId: 'b1', rating: 5, chips: [], tipCents: 300 };

  it('client reviews creator and updates the creator rating', async () => {
    const r = await ReviewService.create('client', input);
    expect(r).toMatchObject({ authorId: 'client', subjectId: 'creator', tipCents: 300 });
    expect(db.creatorProfile.update).toHaveBeenCalled();
  });

  it('creator reviews client, no rating change, no tip', async () => {
    const r = await ReviewService.create('creator', input);
    expect(r).toMatchObject({ authorId: 'creator', subjectId: 'client', tipCents: 0 });
    expect(db.creatorProfile.update).not.toHaveBeenCalled();
  });

  it('rejects outsiders and contact details in text', async () => {
    await expect(ReviewService.create('stranger', input)).rejects.toThrow('not part');
    await expect(ReviewService.create('client', { ...input, text: 'email me at a@b.com' })).rejects.toThrow();
    expect(db.review.create).not.toHaveBeenCalled();
  });

  it('reply: only the reviewed person, contact blocked', async () => {
    db.review.findUnique.mockResolvedValue({ id: 'r1', subjectId: 'creator' });
    await expect(ReviewService.reply('client', 'r1', 'thanks')).rejects.toThrow('Only');
    await expect(ReviewService.reply('creator', 'r1', 'call me 555 123 4567')).rejects.toThrow();
    db.review.update.mockResolvedValue({ id: 'r1', reply: 'thanks' });
    await ReviewService.reply('creator', 'r1', 'thanks');
    expect(db.review.update).toHaveBeenCalledTimes(1);
  });
});

describe('report details', () => {
  it('blocks contact details', async () => {
    const booking = { count: vi.fn().mockResolvedValue(1) };
    (db as any).booking.count = booking.count;
    await expect(
      ReportService.create('a', { targetUserId: 'b', reason: 'x', details: 'whatsapp me' }),
    ).rejects.toThrow();
    expect(db.report.create).not.toHaveBeenCalled();
  });
});
