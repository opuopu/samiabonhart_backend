import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const can = vi.hoisted(() => ({ write: vi.fn() }));
vi.mock('../src/modules/Message/message.service', () => ({ canWriteNow: can.write, conversationRoom: (id: string) => `thread:c:${id}` }));

import { listenForTyping } from '../src/realtime/typing';

const sent: unknown[][] = [];
function connect(userId: string, rooms: string[]) {
  let handler: (d: unknown) => void = () => undefined;
  const socket = {
    rooms: new Set(rooms),
    on: (_e: string, fn: typeof handler) => { handler = fn; },
    to: (room: string) => ({ except: (own: string) => ({ emit: (event: string, data: unknown) => sent.push([room, own, event, data]) }) }),
  };
  listenForTyping(socket as never, userId);
  return async (d: unknown) => { handler(d); await vi.advanceTimersByTimeAsync(0); };
}
const on = { kind: 'booking', id: 'b1', typing: true };

beforeEach(() => { vi.useFakeTimers(); sent.length = 0; can.write.mockReset().mockResolvedValue(true); });
afterEach(async () => { await vi.advanceTimersByTimeAsync(5000); vi.useRealTimers(); });

describe('chat:typing', () => {
  it('goes to the others in the room', async () => {
    await connect('u1', ['thread:b1'])(on);
    expect(sent).toEqual([['thread:b1', 'user:u1', 'chat:typing', { ...on, userId: 'u1' }]]);
    await connect('u2', ['thread:c:c1'])({ kind: 'conversation', id: 'c1', typing: true });
    expect(sent[1][0]).toBe('thread:c:c1');
  });

  it('not from someone who has not joined, and not when they cannot write', async () => {
    await connect('out', [])(on);
    expect(can.write).not.toHaveBeenCalled();
    const inside = connect('u3', ['thread:b1']);
    can.write.mockResolvedValue(false); // blocked or closed
    await inside(on);
    await vi.advanceTimersByTimeAsync(1000);
    can.write.mockRejectedValue(new Error('not part'));
    await inside(on);
    for (const bad of [null, 'x', { kind: 'x', id: 'b1', typing: true }, { kind: 'booking', id: 1, typing: true }, { kind: 'booking', id: 'b1' }]) await inside(bad);
    expect(sent).toEqual([]);
  });

  it('once a second per person, and "stopped" still arrives', async () => {
    const phone = connect('u4', ['thread:b1']);
    const tablet = connect('u4', ['thread:b1']);
    await phone(on);
    await tablet(on);
    await phone({ ...on, typing: false });
    expect(sent).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(sent.map((s) => (s[3] as { typing: boolean }).typing)).toEqual([true, false]);
  });
});
