import type { Prisma } from '../../../generated/prisma/client';
import { prisma } from '../../lib/prisma';
import { SEEN_BY_CREATOR } from '../Booking/booking.constant';
import { GENRE_LINKS_SELECT, tagsOf } from '../Genre/genre.links';
import type { TZipFile } from './zip';

// What goes into the copy of somebody's data. Every field is named here on purpose: a new column is not exported
// until somebody adds it. Rules: only this person's own data. Other people appear by display name, never with their
// messages, contact details, addresses, notes or ids. Left out of their own account: passwords, tokens, payment
// references, ID check results, strikes and what Makora wrote down about them.

const NAME = { select: { displayName: true } } as const;
const nameOf = (p?: { displayName: string | null } | null) => p?.displayName || 'A Makora member';
const oldestFirst = { orderBy: { createdAt: 'asc' } } as const;

/** Credit reasons are keys like "invite:referral:<user id>". The ids belong to other people. */
const plainReason = (reason: string) => reason.replace(/:?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '');

async function profile(userId: string) {
  const u = await prisma.user.findUniqueOrThrow({
    where: { id: userId },
    select: {
      email: true, phone: true, birthday: true, handle: true, displayName: true, avatarUrl: true, coverUrl: true, bio: true, role: true,
      interests: true, placeName: true, homeCity: true, lat: true, lng: true, language: true, distanceUnit: true, mapVisibility: true,
      privateBrowsing: true, publicProfile: true, notificationPrefs: true, acceptedTermsAt: true, termsVersion: true,
      marketingOptIn: true, marketingOptInAt: true, signupSource: true, createdAt: true,
      genres: GENRE_LINKS_SELECT,
      subscriptions: { ...oldestFirst, select: { product: true, tier: true, period: true, status: true, trial: true, periodEnd: true, store: true, createdAt: true } },
      inspiration: { ...oldestFirst, select: { mediaUrl: true, caption: true, createdAt: true } },
      favorites: { ...oldestFirst, select: { createdAt: true, creator: NAME } },
      creator: {
        select: {
          displayName: true, bio: true, city: true, skills: true, languages: true, gearCameras: true, gearCameraOther: true, gearModel: true, gear: true,
          goals: true, status: true, travelRadiusMi: true, availability: true, vacationUntil: true, profileStyle: true, trusted: true,
          ratingSum: true, ratingCount: true, completedCount: true, createdAt: true,
          genres: GENRE_LINKS_SELECT,
          offers: {
            ...oldestFirst, where: { kind: { not: 'CHAT' } },
            select: { title: true, description: true, kind: true, format: true, mode: true, goals: true, durationMin: true, priceCents: true, currency: true, active: true, createdAt: true },
          },
          portfolio: { orderBy: { sort: 'asc' }, select: { mediaUrl: true, kind: true, createdAt: true } },
        },
      },
    },
  });
  const { genres, favorites, subscriptions, inspiration, creator, ...account } = u;
  return {
    account: { ...account, genres: tagsOf(genres).map((g) => g.name) },
    plans: subscriptions,
    savedCreators: favorites.map((f) => ({ name: nameOf(f.creator), savedAt: f.createdAt })),
    inspiration,
    creatorProfile: creator && { ...creator, genres: tagsOf(creator.genres).map((g) => g.name) },
  };
}

const BOOKING = {
  id: true, offerTitle: true, status: true, kind: true, format: true, startsAt: true, durationMin: true, currency: true,
  acceptedAt: true, startedAt: true, deliveredAt: true, releasedAt: true, cancelledAt: true, cancelledBy: true, createdAt: true,
} satisfies Prisma.BookingSelect;

const cancelledBy = (by: string | null, userId: string) => (by === null ? null : by === userId ? 'you' : 'the other person');

async function bookings(userId: string) {
  const [asClient, asCreator] = await Promise.all([
    prisma.booking.findMany({
      where: { clientId: userId }, ...oldestFirst,
      // Place, brief and wishes were written by the client, so only the client gets them.
      select: { ...BOOKING, whereKind: true, placeText: true, platforms: true, vibes: true, brief: true, portfolioConsent: true, priceCents: true, referralDiscountCents: true, promoDiscountCents: true, creator: NAME },
    }),
    prisma.booking.findMany({
      where: { creator: { userId }, ...SEEN_BY_CREATOR }, ...oldestFirst,
      select: { ...BOOKING, priceCents: true, platformFeeCents: true, creatorCents: true, client: NAME },
    }),
  ]);
  return {
    asClient: asClient.map(({ creator, ...b }) => ({ ...b, cancelledBy: cancelledBy(b.cancelledBy, userId), creator: nameOf(creator) })),
    asCreator: asCreator.map(({ client, ...b }) => ({ ...b, cancelledBy: cancelledBy(b.cancelledBy, userId), client: nameOf(client) })),
  };
}

async function meetupsAndWorkshops(userId: string) {
  const EVENT = { title: true, placeText: true, startsAt: true, priceCents: true, cancelledAt: true } as const;
  const SEAT = { amountCents: true, paymentStatus: true, createdAt: true } as const;
  const [hostedMeetups, seats, hostedWorkshops, enrolments] = await Promise.all([
    prisma.meetup.findMany({ where: { hostId: userId }, ...oldestFirst, select: { ...EVENT, description: true, capacity: true, approved: true, createdAt: true } }),
    prisma.meetupRsvp.findMany({ where: { userId }, ...oldestFirst, select: { ...SEAT, meetup: { select: { ...EVENT, host: NAME } } } }),
    prisma.workshop.findMany({ where: { hostId: userId }, ...oldestFirst, select: { ...EVENT, durationMin: true, seats: true, learn: true, createdAt: true } }),
    prisma.workshopEnrolment.findMany({ where: { userId }, ...oldestFirst, select: { ...SEAT, workshop: { select: { ...EVENT, host: NAME } } } }),
  ]);
  return {
    hostedMeetups,
    joinedMeetups: seats.map(({ meetup: { host, ...meetup }, ...seat }) => ({ ...meetup, host: nameOf(host), seat })),
    hostedWorkshops,
    joinedWorkshops: enrolments.map(({ workshop: { host, ...workshop }, ...seat }) => ({ ...workshop, host: nameOf(host), seat })),
  };
}

/** Only what this person wrote. The answers belong to the people who wrote them. */
async function messages(userId: string) {
  const THREAD = { clientId: true, client: NAME, creator: NAME } as const;
  const FILES = { where: { ownerId: userId, status: { not: 'REMOVED' } }, orderBy: { position: 'asc' }, select: { name: true, kind: true, sizeBytes: true } } as const;
  const [chats, circle, tickets, help] = await Promise.all([
    prisma.message.findMany({
      where: { senderId: userId, system: false }, ...oldestFirst,
      select: { body: true, createdAt: true, attachments: FILES, booking: { select: { ...THREAD, offerTitle: true } }, conversation: { select: THREAD } },
    }),
    prisma.meetupChatMessage.findMany({ where: { senderId: userId }, ...oldestFirst, select: { body: true, createdAt: true, meetup: { select: { title: true } } } }),
    prisma.supportMessage.findMany({
      where: { from: 'USER', ticket: { userId } }, ...oldestFirst, select: { body: true, createdAt: true, ticket: { select: { subject: true } } },
    }),
    prisma.aiMessage.findMany({ where: { role: 'USER', conversation: { userId } }, ...oldestFirst, select: { text: true, createdAt: true } }),
  ]);
  return {
    chats: chats.map(({ booking, conversation, attachments, ...m }) => {
      const thread = booking ?? conversation;
      return { to: nameOf(thread?.clientId === userId ? thread.creator : thread?.client), booking: booking?.offerTitle ?? null, ...m, files: attachments };
    }),
    meetupChats: circle.map(({ meetup, ...m }) => ({ meetup: meetup.title, ...m })),
    support: tickets.map(({ ticket, ...m }) => ({ subject: ticket.subject, ...m })),
    assistant: help,
  };
}

async function reviews(userId: string) {
  const REVIEW = { rating: true, chips: true, text: true, createdAt: true, booking: { select: { offerTitle: true } } } as const;
  const [written, received] = await Promise.all([
    prisma.review.findMany({ where: { authorId: userId }, ...oldestFirst, select: { ...REVIEW, tipCents: true, subject: NAME } }),
    // A review about this person is their data too. They already see it in the app.
    prisma.review.findMany({ where: { subjectId: userId }, ...oldestFirst, select: { ...REVIEW, reply: true, author: NAME } }),
  ]);
  return {
    written: written.map(({ subject, booking, ...r }) => ({ about: nameOf(subject), booking: booking.offerTitle, ...r })),
    received: received.map(({ author, booking, reply, ...r }) => ({ by: nameOf(author), booking: booking.offerTitle, ...r, yourReply: reply })),
  };
}

async function payments(userId: string) {
  const [lines, credits] = await Promise.all([
    prisma.ledgerEntry.findMany({
      where: { userId }, ...oldestFirst,
      select: { kind: true, amountCents: true, currency: true, status: true, scheduledFor: true, createdAt: true, booking: { select: { offerTitle: true } } },
    }),
    prisma.creditEntry.findMany({ where: { userId }, ...oldestFirst, select: { amountCents: true, reason: true, expiresAt: true, remainingCents: true, createdAt: true } }),
  ]);
  return {
    payments: lines.map(({ booking, ...l }) => ({ ...l, booking: booking?.offerTitle ?? null })),
    credits: credits.map((c) => ({ ...c, reason: plainReason(c.reason) })),
  };
}

/** Title and time only: the text can quote another person, and the payload holds ids. */
async function notifications(userId: string) {
  const rows = await prisma.notification.findMany({ where: { userId }, ...oldestFirst, select: { type: true, payload: true, readAt: true, createdAt: true } });
  return rows.map(({ payload, ...n }) => {
    const title = (payload as { title?: unknown } | null)?.title;
    return { title: typeof title === 'string' ? title : null, ...n };
  });
}

/** The creator's business records. Their clients appear by name; contact details and notes about them stay out. */
async function studio(userId: string) {
  const mine = { where: { creator: { userId } }, ...oldestFirst };
  const PAYMENT = { kind: true, method: true, status: true, amountCents: true, feeCents: true, netCents: true, refundedCents: true, paidAt: true, createdAt: true } as const;
  const client = { select: { name: true } } as const;
  const [settings, clients, projects, events, services, requests, invoices, contracts, files] = await Promise.all([
    prisma.studioProfile.findFirst({
      where: { creator: { userId } },
      select: { businessName: true, address: true, invoicePrefix: true, defaultTerms: true, defaultTaxBp: true, remindersOn: true, reminderDays: true, taxSetAsidePct: true, bookingLinkOn: true, timeZone: true, createdAt: true },
    }),
    prisma.studioClient.findMany({ where: { creator: { userId }, deletedAt: null }, ...oldestFirst, select: { name: true, source: true, archivedAt: true, createdAt: true } }),
    prisma.studioProject.findMany({ ...mine, select: { name: true, status: true, dueDate: true, priceCents: true, createdAt: true, client } }),
    prisma.studioEvent.findMany({ ...mine, select: { title: true, startsAt: true, endsAt: true, reminderMin: true, createdAt: true, client } }),
    prisma.studioService.findMany({ ...mine, select: { name: true, durationMin: true, priceCents: true, depositPct: true, active: true, createdAt: true } }),
    prisma.studioBookingRequest.findMany({
      ...mine, select: { name: true, serviceName: true, startsAt: true, durationMin: true, priceCents: true, depositCents: true, status: true, createdAt: true, payments: { ...oldestFirst, select: PAYMENT } },
    }),
    prisma.studioInvoice.findMany({
      ...mine,
      select: {
        number: true, status: true, currency: true, subtotalCents: true, discountCents: true, taxBp: true, taxCents: true, totalCents: true, depositCents: true, paidCents: true,
        refundedCents: true, dueDate: true, sentAt: true, paidAt: true, voidedAt: true, createdAt: true, client,
        lines: { orderBy: { sort: 'asc' }, select: { description: true, qty: true, unitPriceCents: true } }, payments: { ...oldestFirst, select: PAYMENT },
      },
    }),
    prisma.studioContract.findMany({ ...mine, select: { title: true, templateKey: true, status: true, sentAt: true, expiresAt: true, decidedAt: true, createdAt: true, client } }),
    prisma.studioFile.findMany({ where: { creator: { userId }, status: 'READY', deletedAt: null }, ...oldestFirst, select: { name: true, mime: true, sizeBytes: true, createdAt: true } }),
  ]);
  const named = <T extends { client: { name: string } | null }>(rows: T[]) => rows.map(({ client: c, ...r }) => ({ client: c?.name ?? null, ...r }));
  const empty = !settings && ![clients, projects, events, services, requests, invoices, contracts, files].some((l) => l.length);
  if (empty) return null;
  return {
    settings, clients, services, files, projects: named(projects), events: named(events), invoices: named(invoices), contracts: named(contracts),
    bookingRequests: requests.map(({ name, ...r }) => ({ client: name, ...r })),
  };
}

const jsonFile = (name: string, data: unknown): TZipFile => ({ name, bytes: Buffer.from(`${JSON.stringify(data, null, 2)}\n`, 'utf8') });

/** The files of the copy, or null when the account is gone. */
export async function collectUserData(userId: string, now: Date): Promise<TZipFile[] | null> {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { deletedAt: true } });
  if (!user || user.deletedAt) return null;
  const readme = [
    `Your Makora data, ${now.toISOString().slice(0, 10)}`,
    '',
    'Each file is JSON and opens in any text editor. Amounts are in cents, times are in UTC.',
    'Other people appear by name only. Messages hold what you wrote, not the answers.',
    '',
  ].join('\n');
  const studioData = await studio(userId);
  return [
    { name: 'README.txt', bytes: Buffer.from(readme, 'utf8') },
    jsonFile('profile.json', await profile(userId)),
    jsonFile('bookings.json', await bookings(userId)),
    jsonFile('meetups-and-workshops.json', await meetupsAndWorkshops(userId)),
    jsonFile('messages.json', await messages(userId)),
    jsonFile('reviews.json', await reviews(userId)),
    jsonFile('payments.json', await payments(userId)),
    jsonFile('notifications.json', await notifications(userId)),
    ...(studioData ? [jsonFile('studio.json', studioData)] : []),
  ];
}
