import httpStatus from 'http-status';
import { codedError } from '../../errors/AppError';
import { logger } from '../../lib/logger';
import { prisma } from '../../lib/prisma';
import { tell } from '../../lib/tell';
import { studioFileUrl } from './studio.files.service';
import { linkState } from './studio.rules';
import { localDay, toDateOnly } from './studio.time';
import { balanceOf, invoiceByToken, logoFile, overdueDays, partiesOf, taxIdOf, zoneOf } from './studioInvoice.service';
import { cardAccount, isOverpaid, LANDED, startStudioCheckout, syncStudioPayment, TPart } from './studioPayment.service';

// The client's own link, no login. Only what is printed on the invoice: no ids, emails or phone numbers.

const TOKEN = /^[A-Za-z0-9_-]{32,128}$/;
const gone = () => codedError(httpStatus.NOT_FOUND, 'This link does not work.', 'STUDIO_LINK_INVALID');

/** Also while Studio is switched off: what was sent can still be opened and paid, like a contract. */
async function load(token: string) {
  const inv = TOKEN.test(token) ? await invoiceByToken(token) : null;
  if (!inv || inv.status === 'DRAFT' || linkState(inv.creator) === 'GONE') throw gone();
  return inv;
}

/** At most one look at Stripe per payment in this time, however often the page asks. */
const CHECK_MS = 4_000;
const lastCheck = new Map<string, number>();

/** Back from Stripe the webhook may still be on its way, so an unfinished payment is read at Stripe. */
export async function checkPending(payments: { id: string; method: string; status: string }[]): Promise<boolean> {
  let changed = false;
  for (const p of payments.filter((x) => x.method === 'CARD' && x.status === 'PENDING')) {
    const now = Date.now();
    if (now - (lastCheck.get(p.id) ?? 0) < CHECK_MS) continue;
    if (lastCheck.size > 5_000) lastCheck.clear();
    lastCheck.set(p.id, now);
    try {
      changed = (await syncStudioPayment(p.id)) || changed;
    } catch (err) {
      logger.warn({ err, paymentId: p.id }, 'Studio payment check failed');
    }
  }
  return changed;
}

export async function viewInvoice(token: string) {
  let inv = await load(token);
  if (!inv.viewedAt && inv.status !== 'VOID') {
    const first = await prisma.studioInvoice.updateMany({ where: { id: inv.id, viewedAt: null }, data: { viewedAt: new Date() } });
    if (first.count) {
      tell(inv.creator.userId, 'studio.invoice_viewed', { invoiceId: inv.id }, 'Invoice opened', `${inv.client.name} opened invoice ${inv.number}.`);
    }
  }
  if (await checkPending(inv.payments)) inv = await load(token);

  const p = partiesOf(inv);
  const logo = await logoFile(inv.creatorId, p.logoFileId);
  const logoUrl = logo ? await studioFileUrl(logo).catch(() => null) : null;
  return {
    creatorName: inv.creator.displayName,
    businessName: p.businessName,
    timeZone: zoneOf(inv),
    number: inv.number,
    status: inv.status,
    overdue: overdueDays(inv, localDay(new Date(), zoneOf(inv))) > 0,
    logoUrl,
    address: p.address,
    taxId: taxIdOf(inv),
    clientName: p.clientName,
    lines: inv.lines.map((l) => ({ description: l.description, qty: l.qty, unitPriceCents: l.unitPriceCents })),
    subtotalCents: inv.subtotalCents,
    discountCents: inv.discountCents,
    taxBp: inv.taxBp,
    taxCents: inv.taxCents,
    totalCents: inv.totalCents,
    depositCents: inv.depositCents,
    paidCents: inv.paidCents,
    refundedCents: inv.refundedCents,
    balanceCents: balanceOf(inv),
    dueDate: toDateOnly(inv.dueDate),
    notes: inv.notes,
    payments: inv.payments.filter((x) => (LANDED as readonly string[]).includes(x.status) && !isOverpaid(x)).map((x) => ({ amountCents: x.amountCents, paidAt: x.paidAt })),
    cardPayments: cardAccount(inv.creator) !== null,
  };
}

export async function payInvoice(token: string, part: TPart) {
  const inv = await load(token);
  return startStudioCheckout({ target: { invoiceId: inv.id }, part, returnPath: `/pay/${token}` });
}
