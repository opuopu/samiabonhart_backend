import { Prisma } from '../../generated/prisma/client';
import { logger } from '../lib/logger';
import { notify } from '../lib/notify';
import { isStudio, studioGraceDays } from '../lib/plus';
import { prisma } from '../lib/prisma';
import { ruleNumber } from '../lib/ruleNumber';
import { onceForEvent } from '../lib/webhookEvent';
import { scanWaitingFiles } from '../modules/Studio/studio.files.scan';
import { abortParts, removeObjects } from '../modules/Studio/studio.files.storage';
import { studioOn } from '../modules/Studio/studio.access';
import { studioSettings } from '../modules/Studio/studio.rules';
import { localTimeText, timeNote } from '../modules/Studio/studio.time';

const BATCH = 200;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** An upload that was started but never finished is removed after this time. */
const UPLOAD_KEEP_MS = DAY;
/** The legal text promises that a deleted file is gone within 30 days. */
const FILE_KEEP_MAX_DAYS = 30;
/** The store renews a little late sometimes. A plan that only ran past its date waits this long for news. */
const RENEWAL_WAIT_MS = DAY;

/** Reminders for the creator's own calendar events. Claimed first, so each is sent once. None while Studio is switched off. */
export async function runStudioEventReminders(now = new Date()): Promise<number> {
  if (!(await studioOn())) return 0;
  const at = now.toISOString();
  const due = await prisma.$queryRaw<{ id: string }[]>`
    SELECT "id" FROM "studio_events"
    WHERE "reminderSentAt" IS NULL AND "reminderMin" IS NOT NULL
      AND "startsAt" > ${at}::timestamp AND "startsAt" <= ${at}::timestamp + "reminderMin" * INTERVAL '1 minute'
    ORDER BY "startsAt" LIMIT ${BATCH}`;
  let sent = 0;
  for (const { id } of due) {
    try {
      const e = await prisma.studioEvent.findUnique({ where: { id }, include: { client: { select: { name: true } }, creator: { select: { id: true, userId: true, status: true } } } });
      if (!e) continue;
      // The start is part of the claim: an event moved in this moment is looked at again next time.
      const claimed = await prisma.studioEvent.updateMany({ where: { id, reminderSentAt: null, startsAt: e.startsAt, reminderMin: e.reminderMin }, data: { reminderSentAt: now } });
      if (!claimed.count || e.creator.status === 'LEFT' || !(await isStudio(e.creator.userId, now))) continue;
      const { timeZone } = await studioSettings(e.creator.id);
      const when = localTimeText(e.startsAt, timeZone);
      const details = [when, e.client ? `with ${e.client.name}` : null, e.place].filter(Boolean).join(', ');
      await notify(e.creator.userId, 'studio.event_reminder', { eventId: e.id, ...timeNote(e.startsAt, when, timeZone) }, {
        title: `Coming up: ${e.title}`, body: `${details}.`, urgent: true, expiresAt: e.startsAt,
      });
      sent++;
    } catch (err) {
      logger.warn({ err, eventId: id }, 'studio event reminder skipped');
    }
  }
  return sent;
}

/** Virus scan of new uploads that wait, and of files saved before there was a scanner. */
export const runStudioFileScan = (): Promise<number> => scanWaitingFiles();

/** Parts of unfinished uploads go first. A file whose parts stay keeps its row and is tried again next time. */
async function abortOpenUploads<T extends { id: string; storageKey: string; uploadId: string | null }>(files: T[]): Promise<T[]> {
  const ready: T[] = [];
  for (const f of files) {
    try {
      if (f.uploadId) await abortParts(f.storageKey, f.uploadId);
      ready.push(f);
    } catch (err) {
      logger.warn({ err, fileId: f.id }, 'unfinished Studio upload not aborted yet');
    }
  }
  return ready;
}

/**
 * Deleted files, refused files, and uploads that were never finished. A deleted file goes one day before
 * STUDIO_FILE_KEEP_DAYS are over, so a day is left to try again when storage fails.
 */
export async function runStudioFileCleanup(now = new Date()): Promise<number> {
  if (!process.env.S3_BUCKET) return 0;
  const keepDays = Math.min(FILE_KEEP_MAX_DAYS, Math.max(1, await ruleNumber('STUDIO_FILE_KEEP_DAYS')));
  const where = {
    OR: [
      { deletedAt: { lte: new Date(now.getTime() - (keepDays - 1) * DAY) } },
      { status: 'REJECTED' },
      { status: 'UPLOADING', createdAt: { lt: new Date(now.getTime() - UPLOAD_KEEP_MS) } },
    ],
  } satisfies Prisma.StudioFileWhereInput;
  let gone = 0;
  let after = '';
  for (;;) {
    const files = await prisma.studioFile.findMany({ where: { ...where, id: { gt: after } }, select: { id: true, storageKey: true, uploadId: true }, orderBy: { id: 'asc' }, take: BATCH });
    if (!files.length) return gone;
    try {
      // Storage first: when it fails, the rows stay and the next run tries again.
      const ready = await abortOpenUploads(files);
      await removeObjects(ready.map((f) => f.storageKey));
      gone += (await prisma.studioFile.deleteMany({ where: { id: { in: ready.map((f) => f.id) } } })).count;
    } catch (err) {
      logger.warn({ err, files: files.length }, 'deleted Studio files not removed yet');
    }
    after = files[files.length - 1].id;
  }
}

const MARK = 'studio_plan_ended:';

/**
 * Tells a creator once that Studio turned read-only: after the days of grace, or at once for a refunded plan. Also
 * when they moved down to Plus. The mark is taken away when they have Studio again, so the next end is told too.
 * Nothing is told while Studio is switched off.
 */
export async function runStudioPlanEnded(now = new Date()): Promise<number> {
  if (!(await studioOn())) return 0;
  const since = new Date(now.getTime() - RENEWAL_WAIT_MS).toISOString();
  const graceSince = new Date(now.getTime() - (await studioGraceDays()) * DAY).toISOString();
  // The same rule as isStudio.
  const usable = Prisma.sql`s."tier" = 'STUDIO' AND (s."graceFrom" > ${graceSince}::timestamp
    OR (s."status" IN ('TRIAL', 'ACTIVE', 'GRACE') AND (s."periodEnd" IS NULL OR s."periodEnd" > ${since}::timestamp)))`;
  await prisma.$executeRaw`
    DELETE FROM "webhook_events" w WHERE w."provider" = 'job' AND w."id" LIKE ${`${MARK}%`} AND EXISTS (
      SELECT 1 FROM "subscriptions" s WHERE w."id" = ${MARK} || s."userId" AND ${usable})`;
  const ended = await prisma.$queryRaw<{ userId: string }[]>`
    SELECT u."id" AS "userId" FROM "users" u JOIN "creator_profiles" c ON c."userId" = u."id"
    WHERE u."deletedAt" IS NULL AND c."status" <> 'LEFT'
      AND (EXISTS (SELECT 1 FROM "subscriptions" s WHERE s."userId" = u."id" AND s."tier" = 'STUDIO')
        OR EXISTS (SELECT 1 FROM "studio_profiles" p WHERE p."creatorId" = c."id"))
      AND NOT EXISTS (SELECT 1 FROM "subscriptions" s WHERE s."userId" = u."id" AND ${usable})
      AND NOT EXISTS (SELECT 1 FROM "webhook_events" w WHERE w."provider" = 'job' AND w."id" = ${MARK} || u."id")
    LIMIT ${BATCH}`;
  let sent = 0;
  for (const { userId } of ended) {
    try {
      const out = await onceForEvent('job', `${MARK}${userId}`, () =>
        notify(userId, 'studio.plan_ended', {}, {
          title: 'Makora Studio is now read-only',
          body: 'Your plan ended. Nothing is deleted. You can still see and download everything, and clients can still pay and sign what you sent. Renew to create and send again.',
        }),
      );
      if (!out.duplicate) sent++;
    } catch (err) {
      logger.warn({ err, userId }, 'studio plan ended notice skipped');
    }
  }
  return sent;
}
