import httpStatus from 'http-status';
import type { Attachment } from '../../../generated/prisma/client';
import AppError from '../../errors/AppError';
import { Page } from '../../lib/pagination';
import { prisma } from '../../lib/prisma';
import { tell } from '../../lib/tell';
import { withAudit } from '../Admin/admin.audit';
import { attachmentsOut, WITH_FILES } from '../Attachment/attachment.out';
import { saveWithFiles, TNewAttachment } from '../Attachment/attachment.service';
import type { TSentFile } from '../Attachment/attachment.validation';

export type TicketStatus = 'OPEN' | 'ANSWERED' | 'CLOSED';

const who = { select: { id: true, handle: true, displayName: true } };

// Text for Makora staff does not pass the contact blocker (R8): only staff read it, and a person may need to give an email or a number.

/** The booking must be the user's own, as client or creator. */
export async function assertOwnBooking(userId: string, bookingId?: string | null): Promise<void> {
  if (!bookingId) return;
  const n = await prisma.booking.count({ where: { id: bookingId, OR: [{ clientId: userId }, { creator: { userId } }] } });
  if (!n) throw new AppError(httpStatus.NOT_FOUND, 'Booking not found');
}

export function sendReceipt(userId: string, ticketId: string): void {
  tell(userId, 'support.received', { ticketId }, 'We got your message', 'We got it and will reply within 1 business day.');
}

type NewTicket = { userId: string; subject: string; bookingId?: string | null; source: 'APP' | 'ASSISTANT_HANDOFF'; messages: string[]; files?: TNewAttachment[] };

/** Creates the ticket with its first message(s) and sends the receipt. Files go with the first message. */
export async function openTicket(t: NewTicket) {
  const now = Date.now();
  const ticket = await prisma.supportTicket.create({
    data: {
      userId: t.userId,
      bookingId: t.bookingId ?? null,
      subject: t.subject,
      source: t.source,
      // One millisecond apart so the transcript always sorts first.
      messages: {
        create: t.messages.map((body, i) => ({
          authorId: t.userId, from: 'USER' as const, body, createdAt: new Date(now + i),
          ...(i === 0 && t.files?.length ? { attachments: { create: t.files } } : {}),
        })),
      },
    },
    select: { id: true, status: true, subject: true, createdAt: true },
  });
  sendReceipt(t.userId, ticket.id);
  return ticket;
}

type TMessageRow = { id: string; from: string; body: string; createdAt: Date; attachments?: Attachment[] };
const messageOut = async (m: TMessageRow) => ({
  id: m.id, from: m.from, text: m.body, createdAt: m.createdAt, attachments: await attachmentsOut(m.attachments),
});

async function ownTicket(userId: string, id: string) {
  const t = await prisma.supportTicket.findUnique({ where: { id }, include: { messages: { orderBy: { createdAt: 'asc' }, include: WITH_FILES } } });
  if (!t || t.userId !== userId) throw new AppError(httpStatus.NOT_FOUND, 'Ticket not found');
  return t;
}

export const SupportService = {
  async listMine(userId: string) {
    const rows = await prisma.supportTicket.findMany({
      where: { userId },
      orderBy: { updatedAt: 'desc' },
      include: { messages: { orderBy: { createdAt: 'desc' }, take: 1, include: WITH_FILES } },
    });
    return Promise.all(rows.map(async (t) => ({
      id: t.id,
      subject: t.subject,
      status: t.status,
      updatedAt: t.updatedAt,
      lastMessage: t.messages[0] ? await messageOut(t.messages[0]) : null,
    })));
  },

  async getMine(userId: string, id: string) {
    const t = await ownTicket(userId, id);
    return { id: t.id, subject: t.subject, status: t.status, bookingId: t.bookingId, messages: await Promise.all(t.messages.map(messageOut)) };
  },

  async create(userId: string, input: { subject: string; message: string; bookingId?: string; attachments?: TSentFile[] }) {
    await assertOwnBooking(userId, input.bookingId);
    return saveWithFiles(userId, 'support', input.attachments ?? [], (files) =>
      openTicket({ userId, subject: input.subject, bookingId: input.bookingId, source: 'APP', messages: [input.message], files }));
  },

  /** A new user message reopens an answered or closed ticket. */
  async addMessage(userId: string, id: string, text: string, attachments: TSentFile[] = []) {
    await ownTicket(userId, id);
    return saveWithFiles(userId, 'support', attachments, async (files) => {
      const [m] = await prisma.$transaction([
        prisma.supportMessage.create({
          data: { ticketId: id, authorId: userId, from: 'USER', body: text, ...(files.length ? { attachments: { create: files } } : {}) },
          include: WITH_FILES,
        }),
        prisma.supportTicket.update({ where: { id }, data: { status: 'OPEN' } }),
      ]);
      return messageOut(m);
    });
  },

  // ----- admin -----
  async adminList(p: Page, status?: string) {
    const where = status ? { status: status as TicketStatus } : {};
    const [rows, total] = await Promise.all([
      prisma.supportTicket.findMany({ where, skip: p.skip, take: p.limit, orderBy: { updatedAt: 'desc' }, include: { user: who } }),
      prisma.supportTicket.count({ where }),
    ]);
    return {
      rows: rows.map((t) => ({ id: t.id, subject: t.subject, status: t.status, source: t.source, user: t.user, bookingId: t.bookingId, updatedAt: t.updatedAt })),
      total,
    };
  },

  async adminDetail(id: string) {
    const t = await prisma.supportTicket.findUnique({ where: { id }, include: { user: who, messages: { orderBy: { createdAt: 'asc' }, include: WITH_FILES } } });
    if (!t) throw new AppError(httpStatus.NOT_FOUND, 'Ticket not found');
    return {
      id: t.id, subject: t.subject, status: t.status, source: t.source, user: t.user, bookingId: t.bookingId,
      createdAt: t.createdAt, updatedAt: t.updatedAt,
      messages: await Promise.all(t.messages.map(async (m) => ({ ...(await messageOut(m)), authorId: m.authorId }))),
    };
  },

  async adminReply(adminId: string, id: string, text: string) {
    const t = await prisma.supportTicket.findUnique({ where: { id }, select: { id: true, userId: true, subject: true } });
    if (!t) throw new AppError(httpStatus.NOT_FOUND, 'Ticket not found');
    const m = await withAudit(adminId, 'SUPPORT_REPLY', `ticket:${id}`, undefined, async (tx) => {
      const created = await tx.supportMessage.create({ data: { ticketId: id, authorId: adminId, from: 'SUPPORT', body: text } });
      await tx.supportTicket.update({ where: { id }, data: { status: 'ANSWERED' } });
      return created;
    });
    const preview = text.length > 140 ? `${text.slice(0, 137)}...` : text;
    tell(t.userId, 'support.reply', { ticketId: id }, 'Makora support replied', preview, { push: true, email: true });
    return messageOut(m);
  },

  async adminSetStatus(adminId: string, id: string, status: TicketStatus) {
    const t = await prisma.supportTicket.findUnique({ where: { id }, select: { id: true } });
    if (!t) throw new AppError(httpStatus.NOT_FOUND, 'Ticket not found');
    return withAudit(adminId, `TICKET_${status}`, `ticket:${id}`, undefined, (tx) =>
      tx.supportTicket.update({ where: { id }, data: { status }, select: { id: true, status: true, updatedAt: true } }),
    );
  },
};
