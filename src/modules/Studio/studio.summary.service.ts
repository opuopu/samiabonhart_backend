import { prisma } from '../../lib/prisma';
import { todayItems } from './studio.calendar.service';
import { studioSettings } from './studio.rules';
import { fromDateOnly, localDay } from './studio.time';
import { studioEarnings } from './studioEarnings.service';
import { invoiceRow } from './studioInvoice.service';

const OVERDUE_SHOWN = 20;
const OPEN = ['SENT' as const, 'PARTIAL' as const];

export async function studioSummary(creatorId: string, now = new Date()) {
  const settings = await studioSettings(creatorId);
  const today = localDay(now, settings.timeZone);
  const open = { creatorId, status: { in: OPEN } };
  const [month, todayList, overdue, creator, hasClient, sent, pendingRequests] = await Promise.all([
    // The same numbers as the earnings screen.
    studioEarnings(creatorId, { period: 'month' }, now),
    todayItems(creatorId, settings.timeZone, now),
    prisma.studioInvoice.findMany({
      where: { ...open, dueDate: { lt: fromDateOnly(today) } }, include: { client: { select: { name: true } } }, orderBy: [{ dueDate: 'asc' }, { id: 'asc' }], take: OVERDUE_SHOWN,
    }),
    prisma.creatorProfile.findUniqueOrThrow({ where: { id: creatorId }, select: { payoutReady: true } }),
    prisma.studioClient.findFirst({ where: { creatorId, source: 'OWN', archivedAt: null }, select: { id: true } }),
    prisma.studioInvoice.findFirst({ where: { creatorId, sentAt: { not: null } }, select: { id: true } }),
    prisma.studioBookingRequest.count({ where: { creatorId, status: 'PENDING', expiresAt: { gt: now } } }),
  ]);
  return {
    monthCents: month.totalCents,
    waitingCents: month.waitingCents,
    waitingCount: month.waitingCount,
    today: todayList,
    overdue: overdue.map((i) => invoiceRow(i, today)),
    setup: {
      businessName: !!settings.businessName, payoutReady: creator.payoutReady, hasClient: !!hasClient, hasSentInvoice: !!sent, dismissed: !!settings.setupDismissedAt,
    },
    pendingRequests,
  };
}
