import { prisma } from '../../lib/prisma';
import { tell } from '../../lib/tell';
import { refundEvent } from './seatPayment.service';
import type { TSeatKind } from './seatPayment.store';

// What happens after a meetup or workshop got `cancelledAt`: who is told, in whose name, and the refunds.

type TEvent = { id: string; hostId: string; title: string };
type TCancel = {
  /** True when the host asked for it, false for Makora. */
  byHost: boolean;
  /** This call set `cancelledAt`. False when it only finishes an earlier cancel. */
  first: boolean;
  /** Somebody gets money back. */
  paid: boolean;
  reason?: string;
};

/** Makora's own cancel is in the audit log, so finishing its refunds later does not put it on the host. */
async function savedCancel(kind: TSeatKind, eventId: string) {
  const row = await prisma.auditLog.findFirst({ where: { action: `${kind.toUpperCase()}_CANCEL`, target: `${kind}:${eventId}` }, orderBy: { at: 'asc' } });
  const reason = (row?.meta as { reason?: unknown } | null | undefined)?.reason;
  return row ? { reason: typeof reason === 'string' ? reason : undefined } : null;
}

export const reasonText = (reason?: string) => (reason ? ` Reason: ${reason.replace(/[\s.]+$/, '')}.` : '');

/** Refunds everyone and tells them. Safe to run again: nobody is refunded or told twice. */
export async function closeEvent(kind: TSeatKind, ev: TEvent, c: TCancel) {
  const saved = c.first ? null : await savedCancel(kind, ev.id);
  const byMakora = !c.byHost || !!saved;
  const who = byMakora ? `Makora cancelled it.${reasonText(c.reason ?? saved?.reason)}` : 'The host cancelled it.';
  // Before the refunds: the event is off even if one of them fails.
  if (c.first && !c.byHost) {
    tell(ev.hostId, `payment.${kind}_cancelled`, { [`${kind}Id`]: ev.id }, `${ev.title} is cancelled`, `${who}${c.paid ? ' Everyone who paid gets their money back.' : ''}`);
  }
  return refundEvent(kind, ev.id, ev.title, { who, first: c.first });
}
