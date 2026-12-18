import type { Server } from 'socket.io';

let io: Server | null = null;

export const setIO = (server: Server) => {
  io = server;
};

export const threadRoom = (bookingId: string) => `thread:${bookingId}`;
export const userRoom = (userId: string) => `user:${userId}`;

/** Closes every open connection of a user, e.g. when the account is suspended. */
export const disconnectUser = (userId: string) => {
  io?.in(userRoom(userId)).disconnectSockets(true);
};

/** No-op when sockets are not started (tests, scripts). */
export function emitToRoom(room: string, event: string, data: unknown) {
  io?.to(room).emit(event, data);
}
