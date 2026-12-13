import httpStatus from 'http-status';
import AppError, { codedError } from '../../errors/AppError';
import { checkContact, CONTACT_BLOCKED_MESSAGE } from '../../lib/contactBlocker';
import { Page } from '../../lib/pagination';
import { prisma } from '../../lib/prisma';
import { tell } from '../../lib/tell';
import { withAudit } from '../Admin/admin.audit';

export type TicketStatus = 'OPEN' | 'ANSWERED' | 'CLOSED';

const who = { select: { id: true, handle: true, displayName: true } };

/** R8 runs on user text here too. A blocked message is refused; it does not add a strike. */
export function assertNoContact(fields: Record<string, string | null | undefined>): void {
  for (const value of Object.values(fields)) {
    const check = checkContact(value);
    if (check.blocked) throw codedError(httpStatus.BAD_REQUEST, CONTACT_BLOCKED_MESSAGE, 'CONTACT_BLOCKED', { reasons: check.reasons });
  }
}

/** The booking must be the user's own, as client or creator. */
export async function assertOwnBooking(userId: string, bookingId?: string | null): Promise<void> {
  if (!bookingId) return;
  const n = await prisma.booking.count({ where: { id: bookingId, OR: [{ clientId: userId }, { creator: { userId } }] } });
  if (!n) throw new AppError(httpStatus.NOT_FOUND, 'Booking not found');
}

export function sendReceipt(userId: string, ticketId: string): void {
  tell(userId, 'support.received', { ticketId }, 'We got your message', 'We got it and will reply within 1 business day.');
}

type NewTicket = { userId: string; subject: string; bookingId?: string | null; source: 'APP' | 'ASSISTANT_HANDOFF'; messages: string[] };

/** Creates the ticket with its first message(s) and sends the receipt. */
export async function openTicket(t: NewTicket) {
  const now = Date.now();
  const ticket = await prisma.supportTicket.create({
    data: {
      userId: t.userId,
      bookingId: t.bookingId ?? null,
      subject: t.subject,
      source: t.source,
      // One millisecond apart so the transcript always sorts first.
      messages: { create: t.messages.map((body, i) => ({ authorId: t.userId, from: 'USER' as const, body, createdAt: new Date(now + i) })) },
    },
    select: { id: true, status: true, subject: true, createdAt: true },
  });
  sendReceipt(t.userId, ticket.id);
  return ticket;
}

const messageOut = (m: { id: string; from: string; body: string; createdAt: Date }) => ({ id: m.id, from: m.from, text: m.body, createdAt: m.createdAt });

async function ownTicket(userId: string, id: string) {
  const t = await prisma.supportTicket.findUnique({ where: { id }, include: { messages: { orderBy: { createdAt: 'asc' } } } });
  if (!t || t.userId !== userId) throw new AppError(httpStatus.NOT_FOUND, 'Ticket not found');
  return t;
}

export const SupportService = {
  async listMine(userId: string) {
    const rows = await prisma.supportTicket.findMany({
      where: { userId },
      orderBy: { updatedAt: 'desc' },
      include: { messages: { orderBy: { createdAt: 'desc' }, take: 1 } },
    });
    return rows.map((t) => ({
      id: t.id,
      subject: t.subject,
      status: t.status,
      updatedAt: t.updatedAt,
      lastMessage: t.messages[0] ? messageOut(t.messages[0]) : null,
    }));
  },

  async getMine(userId: string, id: string) {
    const t = await ownTicket(userId, id);
    return { id: t.id, subject: t.subject, status: t.status, bookingId: t.bookingId, messages: t.messages.map(messageOut) };
  },

  async create(userId: string, input: { subject: string; message: string; bookingId?: string }) {
    assertNoContact({ subject: input.subject, message: input.message });
    await assertOwnBooking(userId, input.bookingId);
    return openTicket({ userId, subject: input.subject, bookingId: input.bookingId, source: 'APP', messages: [input.message] });
  },

  /** A new user message reopens an answered or closed ticket. */
  async addMessage(userId: string, id: string, text: string) {
    await ownTicket(userId, id);
    assertNoContact({ text });
    const [m] = await prisma.$transaction([
      prisma.supportMessage.create({ data: { ticketId: id, authorId: userId, from: 'USER', body: text } }),
      prisma.supportTicket.update({ where: { id }, data: { status: 'OPEN' } }),
    ]);
    return messageOut(m);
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
    const t = await prisma.supportTicket.findUnique({ where: { id }, include: { user: who, messages: { orderBy: { createdAt: 'asc' } } } });
    if (!t) throw new AppError(httpStatus.NOT_FOUND, 'Ticket not found');
    return {
      id: t.id, subject: t.subject, status: t.status, source: t.source, user: t.user, bookingId: t.bookingId,
      createdAt: t.createdAt, updatedAt: t.updatedAt,
      messages: t.messages.map((m) => ({ ...messageOut(m), authorId: m.authorId })),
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
