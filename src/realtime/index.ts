import { Server as HttpServer } from 'http';
import { Server } from 'socket.io';
import config from '../config';
import { resolveUser } from '../middlewares/auth';
import { canJoinConversation, conversationRoom, getThread, markThreadRead } from '../modules/Message/message.service';
import { setIO, threadRoom, userRoom } from './io';
import { listenForTyping } from './typing';

/** Attach Socket.IO. Client sends the access token in auth.token on connect. */
export function initRealtime(httpServer: HttpServer) {
  const io = new Server(httpServer, { cors: { origin: config.cors_origins, credentials: true } });
  setIO(io);

  io.use(async (socket, next) => {
    try {
      const token = (socket.handshake.auth?.token ?? socket.handshake.headers.authorization) as string | undefined;
      if (!token) return next(new Error('unauthorized'));
      const user = await resolveUser(token.replace(/^Bearer\s+/i, ''));
      if (!user) return next(new Error('unauthorized'));
      socket.data.userId = user.id;
      next();
    } catch {
      next(new Error('unauthorized'));
    }
  });

  io.on('connection', (socket) => {
    const userId = socket.data.userId as string;
    socket.join(userRoom(userId));

    socket.on('thread:join', async (bookingId: string, ack?: (ok: boolean) => void) => {
      try {
        await getThread(bookingId, userId);
        await socket.join(threadRoom(bookingId));
        ack?.(true);
      } catch {
        ack?.(false);
      }
    });
    socket.on('conversation:join', async (id: string, ack?: (ok: boolean) => void) => {
      try {
        await canJoinConversation(id, userId);
        await socket.join(conversationRoom(id));
        ack?.(true);
      } catch {
        ack?.(false);
      }
    });
    listenForTyping(socket, userId);
    socket.on('thread:leave', (bookingId: string) => socket.leave(threadRoom(bookingId)));
    socket.on('thread:read', async (bookingId: string) => {
      try { await markThreadRead(bookingId, userId); } catch { /* ignore */ }
    });
  });
  return io;
}
