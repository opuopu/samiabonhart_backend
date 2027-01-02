import config from '../../config';
import { sendEmail } from '../../lib/email';
import { logger } from '../../lib/logger';
import { prisma } from '../../lib/prisma';
import { tell } from '../../lib/tell';
import { isMakoraClient } from './studio.rules';
import { localTimeText, timeNote } from './studio.time';
import { usd } from './studioInvoice.money';

// What the visitor and the creator hear about a booking request (ADR-0026).

export type TVisitorMail = 'RECEIVED' | 'ACCEPTED' | 'DECLINED' | 'EXPIRED' | 'CANCELLED' | 'USE_MAKORA';
export type TMailRequest = {
  email: string;
  serviceName: string;
  startsAt: Date;
  timeZone: string;
  business: string;
  /** Deposit that was paid (received, accepted) or goes back (declined, expired). 0 = none. */
  depositCents: number;
  /** Empty when the page no longer exists. */
  statusUrl: string | null;
  /** Only once the creator said yes: a stranger must not get the creator's address by asking for a time. */
  replyTo?: string;
};

export const requestUrl = (token: string) => `${config.site_url}/book/request/${token}`;

/** Names and messages typed by the visitor are never in these mails: anybody can enter another person's address. */
export async function mailVisitor(kind: TVisitorMail, r: TMailRequest): Promise<boolean> {
  if (!r.email) return false;
  const zone = new Intl.DateTimeFormat('en-US', { timeZone: r.timeZone, timeZoneName: 'short' }).formatToParts(r.startsAt).find((p) => p.type === 'timeZoneName')?.value ?? r.timeZone;
  const what = `${r.serviceName} with ${r.business} on ${localTimeText(r.startsAt, r.timeZone)} (${zone})`;
  const back = r.depositCents > 0 ? [`Your deposit of ${usd(r.depositCents)} is being sent back to your card in full. This can take up to 10 days.`] : [];
  const text: Record<TVisitorMail, { subject: string; lines: string[] }> = {
    RECEIVED: {
      subject: `${r.business} got your request`,
      lines: [
        `You asked for ${what}. ${r.business} will answer soon, and we will email you.`,
        ...(r.depositCents > 0 ? [`We got your deposit of ${usd(r.depositCents)}. You get it back in full if the answer is no.`] : []),
      ],
    },
    ACCEPTED: { subject: `Your time with ${r.business} is confirmed`, lines: [`${r.business} said yes: ${what}.`, `Questions? Reply to this email to reach ${r.business}.`] },
    DECLINED: { subject: `${r.business} cannot take your request`, lines: [`${r.business} cannot do ${what}.`, ...back] },
    EXPIRED: { subject: `Your request to ${r.business} has ended`, lines: [`Your request for ${what} has ended without a booking.`, ...back] },
    CANCELLED: { subject: `Your time with ${r.business} is cancelled`, lines: [`${what} will not take place.`, ...back] },
    USE_MAKORA: {
      subject: `Please book ${r.business} in Makora`,
      lines: [
        `Someone used this email address to ask for ${what}.`,
        `You already booked ${r.business} on Makora, so please book this in the Makora app too. Do not pay a deposit on the booking page: it would be sent back.`,
        'If this was not you, you can ignore this email.',
      ],
    },
  };
  const { subject, lines } = text[kind];
  const link = r.statusUrl && kind !== 'USE_MAKORA' ? [`See your request: ${r.statusUrl}`] : [];
  try {
    return await sendEmail({
      to: r.email,
      subject: subject.replace(/\s+/g, ' '),
      text: ['Hi,', ...lines, ...link, 'Sent with Makora'].join('\n\n'),
      fromName: `${r.business} via Makora`,
      ...(r.replyTo ? { replyTo: r.replyTo } : {}),
    });
  } catch (err) {
    logger.warn({ err, kind }, 'booking request email failed');
    return false;
  }
}

const load = (id: string) =>
  prisma.studioBookingRequest.findUnique({
    where: { id },
    include: { creator: { select: { userId: true, displayName: true, user: { select: { email: true, deletedAt: true } }, studio: { select: { businessName: true, timeZone: true } } } } },
  });
type TLoaded = NonNullable<Awaited<ReturnType<typeof load>>>;

const mailOf = (r: TLoaded, depositCents: number, kind: TVisitorMail): TMailRequest => ({
  email: r.email, serviceName: r.serviceName, startsAt: r.startsAt, timeZone: r.creator.studio?.timeZone ?? 'America/New_York',
  business: r.creator.studio?.businessName || r.creator.displayName, depositCents, statusUrl: requestUrl(r.publicToken),
  ...(kind === 'ACCEPTED' ? { replyTo: r.creator.user.email } : {}),
});

export async function mailRequest(requestId: string, kind: TVisitorMail, depositCents: number): Promise<void> {
  const r = await load(requestId);
  if (r) await mailVisitor(kind, mailOf(r, depositCents, kind));
}

/** A request now waits for the creator: tell them, and confirm it to the visitor. */
export async function announceRequest(requestId: string, depositCents: number): Promise<void> {
  const r = await load(requestId);
  if (!r || r.creator.user.deletedAt) return;
  const makora = await isMakoraClient(r.creatorId, { source: 'OWN', email: r.email, makoraUserId: null });
  const timeZone = r.creator.studio?.timeZone ?? 'America/New_York';
  const when = localTimeText(r.startsAt, timeZone);
  tell(
    r.creator.userId, 'studio.booking_request', { requestId, ...timeNote(r.startsAt, when, timeZone) }, 'New booking request',
    makora ? `${r.name} asked for ${r.serviceName} on ${when}. They booked you on Makora before, so they need to book there.` : `${r.name} asked for ${r.serviceName} on ${when}.`,
  );
  await mailVisitor(makora ? 'USE_MAKORA' : 'RECEIVED', mailOf(r, depositCents, 'RECEIVED'));
}
