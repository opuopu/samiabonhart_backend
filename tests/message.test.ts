import { beforeEach, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({
  booking: { findUnique: vi.fn() },
  block: { findFirst: vi.fn() },
  message: { create: vi.fn() },
  user: { update: vi.fn() },
}));
vi.mock('../src/lib/prisma', () => ({ prisma: db }));
vi.mock('../src/lib/plus', () => ({ isPlus: vi.fn().mockResolvedValue(false) }));
vi.mock('../src/lib/notify', () => ({ notify: vi.fn().mockResolvedValue(null) }));

import { isPlus } from '../src/lib/plus';
import { sendMessage } from '../src/modules/Message/message.service';

const booking = (status: string) => ({
  id: 'b1', status, clientId: 'client', creator: { userId: 'creator' },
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
    expect(db.user.update).toHaveBeenCalledWith({
      where: { id: 'client' }, data: { violationCount: { increment: 1 } },
    });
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
