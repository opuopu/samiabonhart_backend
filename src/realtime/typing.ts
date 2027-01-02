import type { Socket } from 'socket.io';
import { canWriteNow, conversationRoom } from '../modules/Message/message.service';
import { threadRoom, userRoom } from './io';

// "Is typing" in a chat. Passed on to the others in the room, never stored.

const EVERY_MS = 1_000;

/** One event a second per person, over all their devices. */
const waiting = new Map<string, { last?: () => void }>();

function oncePerSecond(userId: string, typing: boolean, send: () => void) {
  const slot = waiting.get(userId);
  if (slot) {
    // "Stopped" is sent when the second is over, so the other side does not keep seeing it.
    slot.last = typing ? undefined : send;
    return;
  }
  const mine: { last?: () => void } = {};
  waiting.set(userId, mine);
  setTimeout(() => {
    waiting.delete(userId);
    if (mine.last) oncePerSecond(userId, false, mine.last);
  }, EVERY_MS).unref();
  send();
}

export function listenForTyping(socket: Socket, userId: string) {
  socket.on('chat:typing', (data: unknown) => {
    const { kind, id, typing } = (data ?? {}) as Record<string, unknown>;
    if ((kind !== 'booking' && kind !== 'conversation') || typeof id !== 'string' || typeof typing !== 'boolean') return;
    const room = kind === 'booking' ? threadRoom(id) : conversationRoom(id);
    if (!socket.rooms.has(room)) return;
    oncePerSecond(userId, typing, () => {
      canWriteNow(kind, id, userId)
        .then((ok) => {
          if (ok) socket.to(room).except(userRoom(userId)).emit('chat:typing', { kind, id, userId, typing });
        })
        .catch(() => undefined);
    });
  });
}
