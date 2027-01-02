import { beforeEach, describe, expect, it, vi } from 'vitest';

// Message ahead (Makora Plus): POST /messages/ahead, service level.

const db = vi.hoisted(() => ({
  creatorProfile: { findUnique: vi.fn() },
  block: { findFirst: vi.fn() },
  conversation: { findUnique: vi.fn(), count: vi.fn(), upsert: vi.fn(), findMany: vi.fn() },
  message: { create: vi.fn(), count: vi.fn(), findMany: vi.fn(), findFirst: vi.fn() },
  booking: { findFirst: vi.fn(), findMany: vi.fn() },
  user: { findUnique: vi.fn() },
}));
const h = vi.hoisted(() => ({ violation: vi.fn(), notify: vi.fn() }));
vi.mock('../src/lib/prisma', () => ({ prisma: db }));
vi.mock('../src/lib/plus', () => ({ isPlus: vi.fn() }));
vi.mock('../src/lib/notify', () => ({ notify: h.notify }));
vi.mock('../src/modules/Strike/violation.service', () => ({ recordViolation: h.violation }));
vi.mock('../src/modules/Moderation/moderation.ai', () => ({ screenMessageLater: vi.fn() }));

import { isPlus } from '../src/lib/plus';
import { UpgradeRequiredError } from '../src/lib/upgrade';
import { MESSAGE_AHEAD_DAILY_LIMIT } from '../src/modules/Message/message.constant';
import { listConversations, messageAhead, sendConversationMessage, startConversation } from '../src/modules/Message/message.service';

const CLIENT = 'client-1';
const MAKER = 'maker-user';
const PROFILE = '7f1f8f4e-0f43-4a53-9a5e-0d2d6f3d9b21';
const CONV = 'conv-1';
const LIVE = { status: 'APPROVED', idStatus: 'VERIFIED', payoutReady: true, marketOpen: true };
const user = (id: string) => ({ id, displayName: id, handle: id, avatarUrl: null, creator: null });
const conversationRow = { id: CONV, clientId: CLIENT, creatorId: PROFILE, bookingId: null, client: user(CLIENT), creator: { userId: MAKER, user: user(MAKER) } };

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(isPlus).mockResolvedValue(true);
  h.notify.mockResolvedValue(null);
  db.creatorProfile.findUnique.mockResolvedValue({ id: PROFILE, userId: MAKER, ...LIVE, user: { suspendedAt: null, deletedAt: null } });
  db.block.findFirst.mockResolvedValue(null);
  db.conversation.findUnique.mockResolvedValue(null);
  db.conversation.count.mockResolvedValue(0);
  db.conversation.upsert.mockResolvedValue({ id: CONV });
  db.message.create.mockImplementation(async ({ data }) => ({ id: 'm1', ...data }));
  db.message.count.mockResolvedValue(0);
  db.user.findUnique.mockResolvedValue(user(CLIENT));
  db.booking.findFirst.mockResolvedValue(null);
});

describe('entitlement', () => {
  it('a free client gets the Plus paywall (402) and nothing is stored', async () => {
    vi.mocked(isPlus).mockResolvedValue(false);
    await expect(messageAhead(CLIENT, PROFILE, 'Hi Lena')).rejects.toBeInstanceOf(UpgradeRequiredError);
    expect(db.conversation.upsert).not.toHaveBeenCalled();
    expect(db.message.create).not.toHaveBeenCalled();
  });

  it('a Plus client opens the conversation and the first message reaches the creator', async () => {
    const r = await messageAhead(CLIENT, PROFILE, 'Hi Lena, I have a trip next month');
    expect(r).toMatchObject({ sent: true, conversationId: CONV });
    expect(db.message.create).toHaveBeenCalledWith({ data: { conversationId: CONV, senderId: CLIENT, body: 'Hi Lena, I have a trip next month' } });
    expect(h.notify).toHaveBeenCalledWith(MAKER, 'chat.message', expect.objectContaining({ conversationId: CONV }), expect.objectContaining({ title: CLIENT }));
  });

  it('the creator must be live', async () => {
    db.creatorProfile.findUnique.mockResolvedValue({ id: PROFILE, userId: MAKER, status: 'PENDING', user: { suspendedAt: null, deletedAt: null } });
    await expect(messageAhead(CLIENT, PROFILE, 'Hi')).rejects.toThrow('Creator not found');
    db.creatorProfile.findUnique.mockResolvedValue({ id: PROFILE, userId: MAKER, ...LIVE, user: { suspendedAt: new Date(), deletedAt: null } });
    await expect(messageAhead(CLIENT, PROFILE, 'Hi')).rejects.toThrow('Creator not found');
    expect(db.message.create).not.toHaveBeenCalled();
  });

  it.each([['idStatus', 'NONE'], ['payoutReady', false], ['marketOpen', false]])('not live (%s): no new chat, but an open one goes on', async (key, value) => {
    db.creatorProfile.findUnique.mockResolvedValue({ id: PROFILE, userId: MAKER, ...LIVE, [key]: value, user: { suspendedAt: null, deletedAt: null } });
    await expect(messageAhead(CLIENT, PROFILE, 'Hi')).rejects.toMatchObject({ statusCode: 404 });
    await expect(startConversation(CLIENT, PROFILE)).rejects.toMatchObject({ statusCode: 404 });
    db.conversation.findUnique.mockResolvedValue({ id: CONV });
    expect(await messageAhead(CLIENT, PROFILE, 'Hi')).toMatchObject({ sent: true });
    expect(await startConversation(CLIENT, PROFILE)).toEqual({ id: CONV });
  });
});

describe('rate limit', () => {
  it(`stops a ${MESSAGE_AHEAD_DAILY_LIMIT + 1}th new creator in 24 hours`, async () => {
    db.conversation.count.mockResolvedValue(MESSAGE_AHEAD_DAILY_LIMIT);
    await expect(messageAhead(CLIENT, PROFILE, 'Hi')).rejects.toMatchObject({ statusCode: 429 });
    expect(db.conversation.count).toHaveBeenCalledWith({ where: { clientId: CLIENT, createdAt: { gte: expect.any(Date) } } });
    expect(db.conversation.upsert).not.toHaveBeenCalled();
  });

  it('writing again to a creator you already messaged does not count', async () => {
    db.conversation.count.mockResolvedValue(MESSAGE_AHEAD_DAILY_LIMIT);
    db.conversation.findUnique.mockResolvedValue({ id: CONV });
    const r = await messageAhead(CLIENT, PROFILE, 'One more thing');
    expect(r.sent).toBe(true);
    expect(db.conversation.count).not.toHaveBeenCalled();
  });
});

describe('contact blocker', () => {
  it('blocks contact details, records the attempt, stores nothing', async () => {
    const r = await messageAhead(CLIENT, PROFILE, 'text me on 555 123 4567');
    expect(r.sent).toBe(false);
    expect(h.violation).toHaveBeenCalledWith(CLIENT, 'CHAT', expect.any(Array));
    expect(db.conversation.upsert).not.toHaveBeenCalled();
    expect(db.message.create).not.toHaveBeenCalled();
  });
});

describe('blocked users', () => {
  it('either side blocking stops the message', async () => {
    db.block.findFirst.mockResolvedValue({ blockerId: MAKER });
    await expect(messageAhead(CLIENT, PROFILE, 'Hi')).rejects.toMatchObject({ statusCode: 404, message: 'Creator not found' });
    expect(db.message.create).not.toHaveBeenCalled();
  });

  it('the creator cannot reply once blocked', async () => {
    (db.conversation as any).findUnique.mockResolvedValue(conversationRow);
    db.block.findFirst.mockResolvedValue({ blockerId: CLIENT });
    await expect(sendConversationMessage(CONV, MAKER, 'Thanks!')).rejects.toThrow('cannot message');
  });
});

describe('creator reply and inbox', () => {
  it('the creator replies in the same conversation', async () => {
    db.conversation.findUnique.mockResolvedValue(conversationRow);
    const r = await sendConversationMessage(CONV, MAKER, 'Happy to help, which dates?');
    expect(r.sent).toBe(true);
    expect(db.message.create).toHaveBeenCalledWith({ data: { conversationId: CONV, senderId: MAKER, body: 'Happy to help, which dates?' } });
  });

  it('the creator inbox tags it Before booking until a booking links it', async () => {
    db.conversation.findMany.mockResolvedValue([{ ...conversationRow, messages: [], chatOffers: [] }]);
    const [before] = await listConversations(MAKER);
    expect(before).toMatchObject({ kind: 'conversation', beforeBooking: true, bookingId: null });
    db.booking.findFirst.mockResolvedValue({ id: 'booking-9' });
    const [after] = await listConversations(MAKER);
    expect(after).toMatchObject({ beforeBooking: false, bookingId: 'booking-9' });
  });
});
