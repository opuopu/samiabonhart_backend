import { Server as HttpServer } from 'http';
import jwt, { JwtPayload } from 'jsonwebtoken';
import { Server } from 'socket.io';
import config from '../config';
import { prisma } from '../lib/prisma';
import { canJoinConversation, conversationRoom, getThread, markThreadRead } from '../modules/Message/message.service';
import { setIO, threadRoom, userRoom } from './io';

/** Attach Socket.IO. Client sends the access token in auth.token on connect. */
export function initRealtime(httpServer: HttpServer) {
  const io = new Server(httpServer, { cors: { origin: config.cors_origins, credentials: true } });
  setIO(io);

  io.use(async (socket, next) => {
    try {
      const token = (socket.handshake.auth?.token ?? socket.handshake.headers.authorization) as string | undefined;
      if (!token) return next(new Error('unauthorized'));
      const decoded = jwt.verify(token.replace(/^Bearer\s+/i, ''), config.jwt_access_secret as string) as JwtPayload;
      if (!decoded.id) return next(new Error('unauthorized'));
      const user = await prisma.user.findUnique({ where: { id: decoded.id as string }, select: { deletedAt: true, suspendedAt: true } });
      if (!user || user.deletedAt || user.suspendedAt) return next(new Error('unauthorized'));
      socket.data.userId = decoded.id as string;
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
    socket.on('thread:leave', (bookingId: string) => socket.leave(threadRoom(bookingId)));
    socket.on('thread:read', async (bookingId: string) => {
      try { await markThreadRead(bookingId, userId); } catch { /* ignore */ }
    });
  });
  return io;
}
