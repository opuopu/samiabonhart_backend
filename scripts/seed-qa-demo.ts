/**
 * QA demo data for live app testing. Local dev database only.
 *
 *   ALLOW_DEMO_SEED=true npx --no-install tsx scripts/seed-qa-demo.ts           # create / refresh
 *   ALLOW_DEMO_SEED=true npx --no-install tsx scripts/seed-qa-demo.ts --purge   # remove it all
 *
 * Creates creator.qa1@example.com (handle qacreator1) and bookings between that creator and the existing
 * client.qa1@example.com in the states the booking screens need. Bookings are rebuilt on every run so the
 * dates stay current. Money rows follow the app: CHARGE + HOLD at accept; PLATFORM_FEE + TRANSFER + RELEASE
 * at release. Provider ids are fake (qa_ prefix); nothing calls Stripe.
 *
 * Creator password: QA_DEMO_PASSWORD, else the one saved in scripts/.qa-demo-credentials, else a new one
 * written there (git-ignored). It is never printed.
 */
import 'dotenv/config';
import { randomBytes, randomInt } from 'crypto';
import { existsSync, readFileSync, writeFileSync } from 'fs';
import path from 'path';
import bcryptJs from 'bcryptjs';
import { prisma } from '../src/lib/prisma';
import { recalcCreatorMarket } from '../src/modules/SignupArea/market.service';
import type { BookingStatus, Prisma } from '../generated/prisma/client';

const CREATOR_EMAIL = 'creator.qa1@example.com';
const CLIENT_EMAIL = 'client.qa1@example.com';
const HANDLE = 'qacreator1';
const PI_PREFIX = 'qa_pi_';
const CREDENTIALS_FILE = path.join(__dirname, '.qa-demo-credentials');
const IMAGE = (n: number) => `https://placehold.co/600x800.jpg?text=QA+${n}`;
const PRICE = 12000;
const FEE = 1200; // PLATFORM_FEE_RATE 0.1
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

type Tx = Prisma.TransactionClient;

function assertLocalDev() {
  const fail = (why: string) => {
    console.error(`seed-qa-demo refused: ${why}`);
    process.exit(1);
  };
  if (process.env.ALLOW_DEMO_SEED !== 'true') fail('set ALLOW_DEMO_SEED=true');
  if (process.env.NODE_ENV === 'production') fail('NODE_ENV is production');
  let host = '';
  try {
    host = new URL(process.env.DATABASE_URL ?? '').hostname;
  } catch {
    fail('DATABASE_URL is missing or not a URL');
  }
  if (!['localhost', '127.0.0.1', '[::1]', '::1'].includes(host)) fail('DATABASE_URL host is not localhost');
}

function creatorPassword(): string {
  const fromEnv = process.env.QA_DEMO_PASSWORD;
  if (fromEnv) return fromEnv;
  if (existsSync(CREDENTIALS_FILE)) {
    const m = /^QA_DEMO_PASSWORD=(.+)$/m.exec(readFileSync(CREDENTIALS_FILE, 'utf8'));
    if (m) return m[1].trim();
  }
  const pw = randomBytes(18).toString('base64url');
  writeFileSync(CREDENTIALS_FILE, `# Local QA demo login. Do not commit.\nQA_DEMO_EMAIL=${CREATOR_EMAIL}\nQA_DEMO_PASSWORD=${pw}\n`, { mode: 0o600 });
  console.log(`New creator password written to ${path.relative(process.cwd(), CREDENTIALS_FILE)}`);
  return pw;
}

// ---------- purge ----------

async function deleteBookings(tx: Tx, where: Prisma.BookingWhereInput) {
  const ids = (await tx.booking.findMany({ where, select: { id: true } })).map((b) => b.id);
  if (!ids.length) return 0;
  const inIds = { in: ids };
  const reviewIds = (await tx.review.findMany({ where: { bookingId: inIds }, select: { id: true } })).map((r) => r.id);
  await tx.report.deleteMany({ where: { OR: [{ bookingId: inIds }, { reviewId: { in: reviewIds } }] } });
  await tx.review.deleteMany({ where: { bookingId: inIds } });
  await tx.message.deleteMany({ where: { bookingId: inIds } });
  await tx.chatOffer.deleteMany({ where: { OR: [{ bookingId: inIds }, { acceptedBookingId: inIds }] } });
  await tx.conversation.updateMany({ where: { bookingId: inIds }, data: { bookingId: null } });
  await tx.rescheduleRequest.deleteMany({ where: { bookingId: inIds } });
  await tx.ledgerEntry.deleteMany({ where: { bookingId: inIds } });
  await tx.creditEntry.deleteMany({ where: { bookingId: inIds } });
  await tx.delivery.deleteMany({ where: { bookingId: inIds } });
  await tx.changeRequest.deleteMany({ where: { bookingId: inIds } });
  await tx.deliveryExtension.deleteMany({ where: { bookingId: inIds } });
  await tx.bookingEvent.deleteMany({ where: { bookingId: inIds } });
  await tx.booking.deleteMany({ where: { id: inIds } });
  return ids.length;
}

async function purge() {
  const user = await prisma.user.findUnique({ where: { email: CREATOR_EMAIL }, include: { creator: true } });
  if (!user) {
    console.log('Nothing to purge: QA creator not found.');
    return;
  }
  const cp = user.creator;
  await prisma.$transaction(async (tx) => {
    if (cp) {
      const n = await deleteBookings(tx, { creatorId: cp.id });
      const convIds = (await tx.conversation.findMany({ where: { creatorId: cp.id }, select: { id: true } })).map((c) => c.id);
      await tx.message.deleteMany({ where: { conversationId: { in: convIds } } });
      await tx.chatOffer.deleteMany({ where: { creatorId: cp.id } });
      await tx.conversation.deleteMany({ where: { id: { in: convIds } } });
      await tx.favorite.deleteMany({ where: { creatorId: cp.id } });
      await tx.portfolioItem.deleteMany({ where: { creatorId: cp.id } });
      await tx.offer.deleteMany({ where: { creatorId: cp.id } });
      await tx.creatorReferralCode.deleteMany({ where: { creatorId: cp.id } });
      await tx.creatorProfile.delete({ where: { id: cp.id } });
      console.log(`Removed ${n} bookings and the creator profile`);
    }
    await tx.ledgerEntry.deleteMany({ where: { userId: user.id } });
    await tx.profileView.deleteMany({ where: { OR: [{ viewerId: user.id }, { viewedId: user.id }] } });
    await tx.refreshToken.deleteMany({ where: { userId: user.id } });
    await tx.device.deleteMany({ where: { userId: user.id } });
    await tx.notification.deleteMany({ where: { userId: user.id } });
    await tx.message.deleteMany({ where: { senderId: user.id } });
    await tx.user.delete({ where: { id: user.id } });
  });
  console.log(`Removed ${CREATOR_EMAIL}`);
}

// ---------- seed ----------

async function upsertCreator(passwordHash: string) {
  const now = new Date();
  const userData = {
    passwordHash,
    emailVerifiedAt: now,
    handle: HANDLE,
    handleSetAt: now,
    displayName: 'Maya QA',
    avatarUrl: IMAGE(0),
    bio: 'QA demo creator. Reels, portraits and short-form edits around Austin.',
    role: 'CREATOR' as const,
    placeName: 'Austin, TX',
    homeCity: 'Austin',
    lat: 30.27,
    lng: -97.74,
    acceptedTermsAt: now,
    termsVersion: 'qa',
    idStatus: 'VERIFIED' as const,
    blueCheck: true,
    publicProfile: true,
    creatorAccessAt: now,
    suspendedAt: null,
    deletedAt: null,
  };
  const user = await prisma.user.upsert({
    where: { email: CREATOR_EMAIL },
    update: userData,
    create: { email: CREATOR_EMAIL, ...userData },
  });
  // Exact point for radius search; the lat/lng columns above are the rounded display values.
  await prisma.$executeRaw`UPDATE "users" SET "location" = ST_SetSRID(ST_MakePoint(${-97.7431}, ${30.2672}), 4326)::geography WHERE "id" = ${user.id}`;

  const weekday = [{ start: '09:00', end: '18:00' }];
  const profileData = {
    displayName: 'Maya QA',
    bio: 'QA demo creator. Reels, portraits and short-form edits around Austin.',
    city: 'Austin, TX',
    skills: ['Reels', 'Portraits', 'Product', 'Editing'],
    languages: ['English', 'Spanish'],
    gearCamera: 'MIRRORLESS' as const,
    gearModel: 'Sony A7 IV',
    gear: ['GIMBAL', 'LIGHTS', 'MICROPHONE'],
    level: 'PRO',
    goals: ['PHOTO', 'REEL', 'EDIT'] as ('PHOTO' | 'REEL' | 'EDIT')[],
    status: 'APPROVED' as const,
    idStatus: 'VERIFIED' as const,
    payoutAccountRef: 'qa_acct_placeholder',
    payoutReady: true,
    travelRadiusMi: 15,
    availability: { timezone: 'America/Chicago', weekly: { mon: weekday, tue: weekday, wed: weekday, thu: weekday, fri: weekday } },
    vacationUntil: null,
    leftAt: null,
  };
  const cp = await prisma.creatorProfile.upsert({
    where: { userId: user.id },
    update: profileData,
    create: { userId: user.id, ...profileData },
  });

  const offers = [
    { title: 'Quick shoot', description: '30 minutes, 10 edited photos', mode: 'FORME' as const, goals: ['PHOTO'] as const, durationMin: 30, priceCents: 6000 },
    { title: 'Standard session', description: '1 hour, 25 edited photos or 1 reel', mode: 'FORME' as const, goals: ['PHOTO', 'REEL'] as const, durationMin: 60, priceCents: PRICE },
    { title: 'Full content day', description: '3 hours, photos + 3 edited reels', mode: 'FORME' as const, goals: ['PHOTO', 'REEL', 'EDIT'] as const, durationMin: 180, priceCents: 30000 },
  ];
  const ids: Record<string, string> = {};
  for (const o of offers) {
    const found = await prisma.offer.findFirst({ where: { creatorId: cp.id, title: o.title, kind: 'STANDARD' } });
    const data = { ...o, goals: [...o.goals], active: true, hiddenAt: null, format: 'IN_PERSON' as const };
    const row = found
      ? await prisma.offer.update({ where: { id: found.id }, data })
      : await prisma.offer.create({ data: { creatorId: cp.id, kind: 'STANDARD', ...data } });
    ids[o.title] = row.id;
  }
  return { user, cp, standardOfferId: ids['Standard session'] };
}

type TSpec = {
  key: string;
  status: BookingStatus;
  path: BookingStatus[];
  startsAt: Date;
  extra?: Partial<Prisma.BookingUncheckedCreateInput>;
};

async function seedBookings(clientId: string, creator: { id: string; userId: string }, offerId: string) {
  const now = Date.now();
  const at = (ms: number) => new Date(now + ms);
  // Remove older runs first, so the dates below are always relative to today.
  const removed = await prisma.$transaction((tx) => deleteBookings(tx, { creatorId: creator.id, paymentIntentId: { startsWith: PI_PREFIX } }));
  if (removed) console.log(`Replaced ${removed} older QA bookings`);

  const specs: TSpec[] = [
    { key: 'accepted', status: 'ACCEPTED', path: ['REQUESTED', 'ACCEPTED'], startsAt: at(DAY) },
    {
      key: 'started_overdue', status: 'STARTED', path: ['REQUESTED', 'ACCEPTED', 'STARTED'], startsAt: at(-8 * DAY),
      extra: { deliveryDueAt: at(-DAY) },
    },
    {
      key: 'started_extension', status: 'STARTED', path: ['REQUESTED', 'ACCEPTED', 'STARTED'], startsAt: at(-5 * DAY),
      extra: { deliveryDueAt: at(2 * DAY), extensionRequests: 1 },
    },
    {
      // Auto-release is deliveredAt + AUTO_RELEASE_HOURS (48), so delivered now = releases in 2 days.
      key: 'delivered', status: 'DELIVERED', path: ['REQUESTED', 'ACCEPTED', 'STARTED', 'DELIVERED'], startsAt: at(-3 * DAY),
      extra: { deliveryDueAt: at(4 * DAY), deliveredAt: at(0) },
    },
    {
      key: 'changes', status: 'CHANGES_REQUESTED', path: ['REQUESTED', 'ACCEPTED', 'STARTED', 'DELIVERED', 'CHANGES_REQUESTED'], startsAt: at(-4 * DAY),
      extra: { deliveryDueAt: at(3 * DAY), deliveredAt: at(-DAY), changeRounds: 1 },
    },
    {
      key: 'released', status: 'RELEASED', path: ['REQUESTED', 'ACCEPTED', 'STARTED', 'DELIVERED', 'RELEASED'], startsAt: at(-10 * DAY),
      extra: { deliveryDueAt: at(-3 * DAY), deliveredAt: at(-6 * DAY), releasedAt: at(-3 * DAY) },
    },
  ];

  for (const s of specs) {
    const requestedAt = new Date(Math.min(s.startsAt.getTime() - 2 * DAY, now - HOUR));
    const acceptedAt = new Date(requestedAt.getTime() + HOUR);
    const startedAt = s.path.includes('STARTED') ? s.startsAt : null;
    const pi = `${PI_PREFIX}${s.key}`;
    await prisma.$transaction(async (tx) => {
      const b = await tx.booking.create({
        data: {
          clientId,
          creatorId: creator.id,
          offerId,
          offerTitle: 'Standard session',
          durationMin: 60,
          format: 'IN_PERSON',
          status: s.status,
          kind: 'SCHEDULED',
          startsAt: s.startsAt,
          requestedAt,
          whereKind: 'CREATOR_SPOT',
          placeText: 'Zilker Park, Austin TX',
          platforms: ['instagram', 'tiktok'],
          vibes: ['natural', 'golden hour'],
          brief: `[qa] ${s.key}: portraits and one short reel for my page.`,
          portfolioConsent: true,
          priceCents: PRICE,
          platformFeeCents: FEE,
          creatorCents: PRICE - FEE,
          currency: 'usd',
          sessionCode: String(randomInt(0, 10_000)).padStart(4, '0'),
          paymentIntentId: pi,
          expiresAt: acceptedAt,
          acceptedAt,
          startedAt,
          ...s.extra,
        },
      });

      // Status history, one event per step.
      let t = requestedAt.getTime();
      let from: BookingStatus | null = null;
      for (const to of s.path) {
        const actorId = to === 'REQUESTED' || to === 'CHANGES_REQUESTED' || to === 'RELEASED' ? clientId : creator.userId;
        await tx.bookingEvent.create({
          data: {
            bookingId: b.id, from, to, actorId, at: new Date(t),
            ...(to === 'DELIVERED' ? { meta: { round: 1 } } : {}),
            deliveryNote: to === 'DELIVERED' ? 'Here are your edits. Two picks attached, the reel follows the same grade. Enjoy!' : null,
          },
        });
        from = to;
        t = Math.min(t + DAY, now);
      }

      // Money: CHARGE + HOLD at accept (finalizeAccept).
      const money: Prisma.LedgerEntryCreateManyInput[] = [
        { bookingId: b.id, userId: clientId, kind: 'CHARGE', amountCents: PRICE, providerRef: pi, idempotencyKey: `${b.id}:charge`, status: 'DONE', createdAt: acceptedAt },
        { bookingId: b.id, kind: 'HOLD', amountCents: PRICE, idempotencyKey: `${b.id}:hold`, status: 'DONE', createdAt: acceptedAt },
      ];
      if (s.status === 'RELEASED') {
        // releaseBooking → settlementEntries(tag 'settle') + RELEASE memo. Transfer still scheduled.
        const releasedAt = s.extra?.releasedAt as Date;
        money.push(
          { bookingId: b.id, kind: 'PLATFORM_FEE', amountCents: FEE, idempotencyKey: `${b.id}:settle:fee`, status: 'DONE', createdAt: releasedAt },
          {
            bookingId: b.id, userId: creator.userId, kind: 'TRANSFER', amountCents: PRICE - FEE, idempotencyKey: `${b.id}:settle:transfer`,
            scheduledFor: at(DAY), status: 'SCHEDULED', createdAt: releasedAt,
          },
          { bookingId: b.id, kind: 'RELEASE', amountCents: PRICE, idempotencyKey: `${b.id}:release`, status: 'DONE', createdAt: releasedAt },
        );
      }
      await tx.ledgerEntry.createMany({ data: money.map((m) => ({ currency: 'usd', ...m })) });

      if (['DELIVERED', 'CHANGES_REQUESTED', 'RELEASED'].includes(s.status)) {
        const deliveredAt = (s.extra?.deliveredAt as Date) ?? at(0);
        const files = s.status === 'DELIVERED' ? [1, 2] : [1];
        await tx.delivery.createMany({
          data: files.map((n) => ({ bookingId: b.id, fileUrl: IMAGE(n), previewUrl: IMAGE(n), round: 1, createdAt: deliveredAt })),
        });
      }
      if (s.status === 'CHANGES_REQUESTED') {
        await tx.changeRequest.create({
          data: { bookingId: b.id, round: 1, reason: 'EDIT', details: 'Could you warm up the colours a little and crop the second photo to 4:5?', requestedById: clientId },
        });
      }
      if (s.key === 'started_extension') {
        const due = s.extra?.deliveryDueAt as Date;
        const ext = await tx.deliveryExtension.create({
          data: {
            bookingId: b.id, by: 'CREATOR', requestedById: creator.userId, previousDueAt: due, newDueAt: new Date(due.getTime() + 3 * DAY),
            reason: 'Editing is taking longer than planned, I want the reel to look right.', status: 'PENDING',
          },
        });
        await tx.booking.update({ where: { id: b.id }, data: { pendingExtensionId: ext.id } });
      }
    });
    console.log(`Booking ${s.key}: ${s.status}`);
  }

  // The released booking counts as completed on the profile.
  await prisma.creatorProfile.update({ where: { id: creator.id }, data: { completedCount: 1, uniqueClients: 1 } });
}

async function main() {
  assertLocalDev();
  if (process.argv.includes('--purge')) {
    await purge();
    return;
  }
  const client = await prisma.user.findUnique({ where: { email: CLIENT_EMAIL } });
  if (!client) {
    console.error(`${CLIENT_EMAIL} does not exist. Sign up with it in the app first, then run this again.`);
    process.exitCode = 1;
    return;
  }
  const rounds = Number(process.env.BCRYPT_SALT_ROUND) || 12;
  const passwordHash = await bcryptJs.hash(creatorPassword(), rounds);
  const { user, cp, standardOfferId } = await upsertCreator(passwordHash);
  await recalcCreatorMarket(user.id);
  console.log(`Creator ${CREATOR_EMAIL} (@${HANDLE}) ready`);
  await seedBookings(client.id, { id: cp.id, userId: user.id }, standardOfferId);
  console.log('QA demo data ready.');
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
