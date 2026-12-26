import type { BookingStatus, Mode, OfferFormat } from '../../../generated/prisma/client';
import { prisma } from '../../lib/prisma';
import { isRemote } from '../Offer/offer.remote';
import { rule } from './booking.rules';

const DAY = 86_400_000;

/** A lesson or a call may have nothing to hand over (ADR-0023); every other session must deliver files. */
export const needsDelivery = (mode: Mode | string | null | undefined, format: OfferFormat | null | undefined) => mode !== 'TEACH' && !isRemote(format);

/** First delivery is due DELIVERY_DUE_DAYS after the session ends (start + booked length). */
export async function deliveryDueFrom(startedAt: Date, durationMin: number | null | undefined): Promise<Date> {
  return new Date(startedAt.getTime() + (durationMin ?? 0) * 60_000 + (await rule('DELIVERY_DUE_DAYS')) * DAY);
}

type TDeliveryRow = {
  id: string;
  status: string;
  deliveryDueAt?: Date | null;
  extensionRequests?: number | null;
  moreTimeGrants?: number | null;
  pendingExtensionId?: string | null;
};

/** A delivery is awaited: the first one after the session, or a new version after a change request. */
export const AWAITING_DELIVERY: BookingStatus[] = ['STARTED', 'CHANGES_REQUESTED'];
export const awaitsDelivery = (b: Pick<TDeliveryRow, 'status' | 'deliveryDueAt'>) => (AWAITING_DELIVERY as string[]).includes(b.status) && !!b.deliveryDueAt;

/** Days from `from` until a delivery is due (DELIVERY_DUE_DAYS). Used when the client asks for a change. */
export const deliveryDueAfter = async (from: Date) => new Date(from.getTime() + (await rule('DELIVERY_DUE_DAYS')) * DAY);

/** True while a delivery is awaited and its due date has passed. */
export const isOverdue = (b: Pick<TDeliveryRow, 'status' | 'deliveryDueAt'>, now = new Date()) =>
  awaitsDelivery(b) && now.getTime() >= (b.deliveryDueAt as Date).getTime();

/** Every change of the due date on a booking, oldest first. */
export async function extensionsOf(bookingId: string) {
  const rows = await prisma.deliveryExtension.findMany({ where: { bookingId }, orderBy: { createdAt: 'asc' } });
  return rows
    .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
    .map((e) => ({
      id: e.id, by: e.by, status: e.status, previousDueAt: e.previousDueAt, newDueAt: e.newDueAt,
      reason: e.reason ?? null, createdAt: e.createdAt, answeredAt: e.answeredAt ?? null,
    }));
}

/**
 * Where the delivery deadline stands, for both apps and the admin panel. `overdue` and `autoRefundAt` are set
 * only while a delivery is awaited (first delivery, or a new version after a change request); once delivered or refunded the status has changed.
 */
export async function deliveryInfo(b: TDeliveryRow, now = new Date()) {
  const [extMax, extDays, moreMax, graceDays] = await Promise.all([
    rule('DELIVERY_EXTENSION_MAX'), rule('DELIVERY_EXTENSION_MAX_DAYS'), rule('DELIVERY_MORE_TIME_MAX'), rule('DELIVERY_REFUND_GRACE_DAYS'),
  ]);
  const due = b.deliveryDueAt ?? null;
  const waiting = awaitsDelivery(b);
  const used = b.extensionRequests ?? 0;
  const given = b.moreTimeGrants ?? 0;
  // Bookings in a list rarely have a request: skip the query when the counters say there is none.
  const extensions = used + given > 0 ? await extensionsOf(b.id) : [];
  return {
    deliveryDueAt: due,
    overdue: isOverdue(b, now),
    autoRefundAt: waiting ? new Date((due as Date).getTime() + graceDays * DAY) : null,
    extensions,
    pendingExtension: (b.pendingExtensionId && extensions.find((e) => e.id === b.pendingExtensionId && e.status === 'PENDING')) || null,
    extensionsMax: extMax,
    extensionsLeft: Math.max(0, extMax - used),
    extensionMaxDays: extDays,
    moreTimeMax: moreMax,
    moreTimeLeft: Math.max(0, moreMax - given),
  };
}
