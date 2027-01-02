import httpStatus from 'http-status';
import AppError from '../../errors/AppError';
import { prisma } from '../../lib/prisma';
import { saveWithFiles } from '../Attachment/attachment.service';
import type { TSentFile } from '../Attachment/attachment.validation';
import { classifyReportLater } from '../AiTools/aiTools.service';

/**
 * You can report people you can come across in the app: someone you booked or wrote with (either direction), a creator,
 * or the host of a meetup or workshop. With a booking, only the other side of that booking. Never yourself or staff.
 * The answer is the same for a stranger and for an id that does not exist.
 */
export async function canReport(reporterId: string, targetId: string, bookingId?: string): Promise<boolean> {
  if (reporterId === targetId) return false;
  const pair = [
    { clientId: reporterId, creator: { userId: targetId } },
    { clientId: targetId, creator: { userId: reporterId } },
  ];
  const n = await prisma.booking.count({
    where: { OR: pair, ...(bookingId ? { id: bookingId } : {}) },
  });
  if (n > 0) return true;
  if (bookingId) return false;
  const target = await prisma.user.findUnique({ where: { id: targetId }, select: { role: true, deletedAt: true } });
  if (!target || target.deletedAt || target.role === 'ADMIN') return false;
  const found = await Promise.all([
    prisma.creatorProfile.count({ where: { userId: targetId } }),
    prisma.conversation.count({ where: { OR: pair } }),
    prisma.meetup.count({ where: { hostId: targetId, approved: true } }),
    prisma.workshop.count({ where: { hostId: targetId } }),
  ]);
  return found.some((c) => c > 0);
}

/** Files on one report, also when more are added later. */
const REPORT_FILES_MAX = 12;

// Files of a report are only ever returned by the admin routes: the person it is about must never see them.
const created = (files: object[]) => (files.length ? { attachments: { create: files as never } } : {});

/** The same problem sent again: still one open report, with the new files added to it. */
async function addFiles<T extends { id: string }>(report: T, reporterId: string, files: TSentFile[]): Promise<T> {
  if (!files.length) return report;
  const before = await prisma.attachment.count({ where: { reportId: report.id } });
  if (before + files.length > REPORT_FILES_MAX) throw new AppError(httpStatus.BAD_REQUEST, `A report can have up to ${REPORT_FILES_MAX} files`);
  await saveWithFiles(reporterId, 'report', files, (rows) =>
    prisma.attachment.createMany({ data: rows.map((r, i) => ({ ...r, reportId: report.id, position: before + i })) }));
  return report;
}

/**
 * REV-02: anyone signed in can report a review they can see, except their own. The report targets
 * the review's author. A second open report from the same person returns the first one.
 */
async function reportReview(reporterId: string, input: { reviewId: string; reason: string; details?: string; attachments: TSentFile[] }) {
  const review = await prisma.review.findUnique({ where: { id: input.reviewId }, select: { id: true, authorId: true, bookingId: true } });
  if (!review) throw new AppError(httpStatus.NOT_FOUND, 'Review not found');
  if (review.authorId === reporterId) throw new AppError(httpStatus.BAD_REQUEST, 'You cannot report your own review');
  const open = await prisma.report.findFirst({ where: { reporterId, reviewId: review.id, status: { in: ['OPEN', 'REVIEWING'] } } });
  if (open) return addFiles(open, reporterId, input.attachments);
  const report = await saveWithFiles(reporterId, 'report', input.attachments, (files) => prisma.report.create({
    data: {
      reporterId,
      targetUserId: review.authorId,
      bookingId: review.bookingId,
      reviewId: review.id,
      reason: input.reason,
      details: input.details,
      ...created(files),
    },
  }));
  classifyReportLater(report.id);
  return report;
}

/** With only a booking, the report is about the other side of it. 404 for anyone who is not part of the booking. */
async function otherSide(reporterId: string, bookingId: string): Promise<string> {
  const b = await prisma.booking.findUnique({ where: { id: bookingId }, select: { clientId: true, creatorId: true } });
  const creator = b && (await prisma.creatorProfile.findUnique({ where: { id: b.creatorId }, select: { userId: true } }));
  if (b && creator && b.clientId === reporterId) return creator.userId;
  if (b && creator && creator.userId === reporterId) return b.clientId;
  throw new AppError(httpStatus.NOT_FOUND, 'Booking not found');
}

export const ReportService = {
  async create(reporterId: string, input: { targetUserId?: string; bookingId?: string; reviewId?: string; reason: string; details?: string; attachments?: TSentFile[] }) {
    const attachments = input.attachments ?? [];
    if (input.reviewId) return reportReview(reporterId, { reviewId: input.reviewId, reason: input.reason, details: input.details, attachments });
    if (!input.targetUserId && !input.bookingId) throw new AppError(httpStatus.BAD_REQUEST, 'Give targetUserId, bookingId or reviewId');
    const targetUserId = input.targetUserId ?? (await otherSide(reporterId, input.bookingId as string));
    if (!(await canReport(reporterId, targetUserId, input.bookingId))) {
      throw new AppError(httpStatus.FORBIDDEN, 'You cannot report this person');
    }
    // The same words sent twice, or the question after a call answered again, stay one open report.
    const same = await prisma.report.findFirst({
      where: {
        reporterId, targetUserId, bookingId: input.bookingId ?? null, reason: input.reason, reviewId: null, status: { in: ['OPEN', 'REVIEWING'] },
        ...(input.details || !input.bookingId ? { details: input.details ?? null } : {}),
      },
    });
    if (same) return addFiles(same, reporterId, attachments);
    const report = await saveWithFiles(reporterId, 'report', attachments, (files) => prisma.report.create({
      data: {
        reporterId,
        targetUserId,
        bookingId: input.bookingId,
        reason: input.reason,
        details: input.details,
        ...created(files),
      },
    }));
    classifyReportLater(report.id);
    return report;
  },
};
