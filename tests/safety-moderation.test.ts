import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  process.env.S3_PUBLIC_BASE_URL = 'https://cdn.test';
});

const db = vi.hoisted(() => {
  const model = (...fns: string[]) => Object.fromEntries(fns.map((f) => [f, vi.fn()]));
  const m: Record<string, Record<string, ReturnType<typeof vi.fn>>> = {
    user: model('findUnique', 'update', 'updateMany'),
    violation: model('create'),
    strike: model('count', 'create', 'findMany'),
    creatorProfile: model('updateMany'),
    moderationItem: model('upsert', 'update', 'findUnique', 'findMany', 'count'),
    portfolioItem: model('deleteMany'),
    inspirationItem: model('deleteMany'),
    auditLog: model('create'),
    review: model('findUnique'),
    report: model('findFirst', 'create'),
    city: model('findFirst'),
    booking: model('findUnique'),
    bookingEvent: model('findMany', 'findFirst'),
  };
  // Booking detail lists change requests; none in these tests.
  m.changeRequest = { findMany: vi.fn().mockResolvedValue([]) };
  const root: Record<string, unknown> = { ...m, $transaction: vi.fn() };
  return root as Record<string, Record<string, ReturnType<typeof vi.fn>>> & { $transaction: ReturnType<typeof vi.fn> };
});
vi.mock('../src/lib/prisma', () => ({ prisma: db }));

const rules: Record<string, unknown> = {
  VIOLATIONS_PER_WARNING: 3,
  STRIKE_LADDER: ['WARNING', 'TRUSTED_LOSS', 'REMOVAL'],
  DEFAULT_EMERGENCY_NUMBER: '112',
  CHECKIN_MAX_ATTEMPTS: 3,
};
vi.mock('../src/lib/businessRules', () => ({
  getBusinessRule: vi.fn(async (k: string) => rules[k]),
  clearBusinessRuleCache: vi.fn(),
}));
vi.mock('../src/lib/notify', () => ({ notify: vi.fn().mockResolvedValue(null) }));

import { notify } from '../src/lib/notify';
import { AdminService } from '../src/modules/Admin/admin.service';
import { setModerationProvider, rekognitionConfigured } from '../src/modules/Moderation/moderation.provider';
import {
  hiddenUrls, keyFromUrl, ModerationAdminService, moderateUpload, visibleOnly, visibleUrl,
} from '../src/modules/Moderation/moderation.service';
import { ReportService } from '../src/modules/Report/report.service';
import { createReportSchema } from '../src/modules/Report/report.validation';
import { emergencyNumber } from '../src/modules/Safety/safety.service';
import { StrikeService } from '../src/modules/Strike/strike.service';
import { crossesStrikeLine, recordViolation } from '../src/modules/Strike/violation.service';

const url = (k: string) => `https://cdn.test/${k}`;
const UUID = '11111111-1111-4111-8111-111111111111';

beforeEach(() => {
  vi.clearAllMocks();
  db.$transaction.mockImplementation((fn: (tx: unknown) => unknown) => fn(db));
  setModerationProvider(null);
});

describe('SAFE-03 violations and automatic strikes', () => {
  it('adds a strike every VIOLATIONS_PER_WARNING violations', () => {
    expect([1, 2, 3, 4, 5, 6].map((n) => crossesStrikeLine(n, 3))).toEqual([false, false, true, false, false, true]);
    expect(crossesStrikeLine(3, 0)).toBe(false);
  });

  it('records a violation without a strike below the line', async () => {
    db.user.update.mockResolvedValue({ violationCount: 2 });
    const r = await recordViolation('u1', 'CHAT', ['phone']);
    expect(db.violation.create).toHaveBeenCalledWith({ data: { userId: 'u1', source: 'CHAT', reason: 'phone' } });
    expect(db.strike.create).not.toHaveBeenCalled();
    expect(r.strike).toBeNull();
  });

  it('issues the next ladder strike and a push on the third violation', async () => {
    db.user.update.mockResolvedValue({ violationCount: 3 });
    db.strike.count.mockResolvedValue(0);
    db.strike.create.mockImplementation(async ({ data }) => ({ id: 's1', ...data }));
    const r = await recordViolation('u1', 'BIO', 'bio');
    expect(db.strike.create.mock.calls[0][0].data.level).toBe('WARNING');
    expect(r.strike?.level).toBe('WARNING');
    expect(vi.mocked(notify).mock.calls[0][1]).toBe('policy.warning');
  });

  it('never throws when the database fails', async () => {
    db.user.update.mockRejectedValue(new Error('down'));
    await expect(recordViolation('u1', 'NOTE')).resolves.toEqual({ strike: null });
  });

  it('summary gives count, level and violations left before the next strike', async () => {
    db.strike.findMany.mockResolvedValue([{ id: 's2', level: 'TRUSTED_LOSS' }, { id: 's1', level: 'WARNING' }]);
    db.user.findUnique.mockResolvedValue({ violationCount: 7 });
    const s = await StrikeService.summary('u1');
    expect(s).toMatchObject({ strikeCount: 2, level: 'TRUSTED_LOSS', violationCount: 7, violationsPerWarning: 3, violationsUntilNextStrike: 2 });
  });
});

describe('SAFE-04 moderation', () => {
  beforeEach(() => {
    db.moderationItem.upsert.mockImplementation(async ({ create }) => ({ id: 'm1', status: 'PENDING', ...create }));
    db.moderationItem.update.mockImplementation(async ({ data }) => ({ id: 'm1', storageKey: 'users/u1/portfolio/a.jpg', ...data }));
  });

  it('only accepts our own media URLs', () => {
    expect(keyFromUrl(url('users/u1/portfolio/a.jpg'))).toBe('users/u1/portfolio/a.jpg');
    expect(keyFromUrl('https://evil.test/users/u1/a.jpg')).toBeNull();
    expect(keyFromUrl(url('users/../secret.jpg'))).toBeNull();
  });

  it('detects Rekognition only with region and credentials', () => {
    expect(rekognitionConfigured({ AWS_REGION: 'us-east-1' })).toBe(false);
    expect(rekognitionConfigured({ AWS_REGION: 'us-east-1', AWS_ACCESS_KEY_ID: 'a', AWS_SECRET_ACCESS_KEY: 'b' })).toBe(true);
  });

  it('without a provider the item stays PENDING', async () => {
    const item = await moderateUpload('u1', url('users/u1/portfolio/a.jpg'), 'portfolio');
    expect(db.moderationItem.upsert.mock.calls[0][0].create).toEqual({ ownerId: 'u1', storageKey: 'users/u1/portfolio/a.jpg', kind: 'portfolio' });
    expect(item?.status).toBe('PENDING');
    expect(db.moderationItem.update).not.toHaveBeenCalled();
  });

  it('flags an image when the provider returns labels, OK when clean', async () => {
    const scanImage = vi.fn().mockResolvedValueOnce([{ name: 'Explicit Nudity', confidence: 97 }]).mockResolvedValueOnce([]);
    setModerationProvider({ name: 'fake', scanImage });
    expect((await moderateUpload('u1', url('users/u1/portfolio/a.jpg'), 'portfolio'))?.status).toBe('FLAGGED');
    expect((await moderateUpload('u1', url('users/u1/portfolio/b.jpg'), 'portfolio'))?.status).toBe('OK');
  });

  it('does not scan videos or ignore errors from the provider', async () => {
    const scanImage = vi.fn().mockRejectedValue(new Error('aws down'));
    setModerationProvider({ name: 'fake', scanImage });
    expect((await moderateUpload('u1', url('users/u1/delivery/v.mp4'), 'delivery'))?.status).toBe('PENDING');
    expect(scanImage).not.toHaveBeenCalled();
    await expect(moderateUpload('u1', url('users/u1/portfolio/a.jpg'), 'portfolio')).resolves.toBeNull();
  });

  it('hides flagged and removed media from public lists', async () => {
    db.moderationItem.findMany.mockResolvedValue([{ storageKey: 'users/u1/portfolio/bad.jpg' }]);
    const rows = [{ mediaUrl: url('users/u1/portfolio/ok.jpg') }, { mediaUrl: url('users/u1/portfolio/bad.jpg') }];
    expect(await visibleOnly(rows, (r) => r.mediaUrl)).toEqual([rows[0]]);
    expect(db.moderationItem.findMany.mock.calls[0][0].where.status).toEqual({ in: ['FLAGGED', 'REMOVED'] });
    expect(await visibleUrl(url('users/u1/portfolio/bad.jpg'))).toBeNull();
    expect((await hiddenUrls([null, 'https://other.test/x.jpg'])).size).toBe(0);
  });

  it('admin approve and remove are audit-logged; remove takes the media down', async () => {
    db.moderationItem.findUnique.mockResolvedValue({ id: 'm1', ownerId: 'u1', kind: 'avatar', storageKey: 'users/u1/avatar/a.jpg' });
    await ModerationAdminService.approve('a1', 'm1');
    expect(db.moderationItem.update.mock.calls[0][0].data).toEqual({ status: 'OK', reviewedById: 'a1' });
    expect(db.auditLog.create.mock.calls[0][0].data).toMatchObject({ adminId: 'a1', action: 'MODERATION_APPROVE', target: 'moderation:m1' });

    await ModerationAdminService.remove('a1', 'm1', 'nudity');
    expect(db.moderationItem.update.mock.calls[1][0].data.status).toBe('REMOVED');
    expect(db.user.updateMany.mock.calls[0][0]).toEqual({ where: { id: 'u1', avatarUrl: url('users/u1/avatar/a.jpg') }, data: { avatarUrl: null } });
    expect(db.portfolioItem.deleteMany).toHaveBeenCalled();
    expect(db.auditLog.create.mock.calls[1][0].data).toMatchObject({ action: 'MODERATION_REMOVE', meta: { reason: 'nudity' } });
  });

  it('404 for an unknown item', async () => {
    db.moderationItem.findUnique.mockResolvedValue(null);
    await expect(ModerationAdminService.approve('a1', 'x')).rejects.toThrow('not found');
    expect(db.auditLog.create).not.toHaveBeenCalled();
  });
});

describe('REV-02 report a review', () => {
  it('needs targetUserId or reviewId', async () => {
    await expect(createReportSchema.parseAsync({ body: { reason: 'SPAM' } })).rejects.toThrow();
    await expect(createReportSchema.parseAsync({ body: { reason: 'FAKE_OR_ABUSIVE_REVIEW', reviewId: UUID } })).resolves.toBeTruthy();
  });

  it('reports the review author and links the review and booking', async () => {
    db.review.findUnique.mockResolvedValue({ id: 'r1', authorId: 'author', bookingId: 'b1', subjectId: 'maker', booking: { creator: { userId: 'maker' } } });
    db.report.findFirst.mockResolvedValue(null);
    db.report.create.mockImplementation(async ({ data }) => ({ id: 'rep1', ...data }));
    const rep = await ReportService.create('me', { reviewId: 'r1', reason: 'FAKE_OR_ABUSIVE_REVIEW' });
    expect(rep).toMatchObject({ reporterId: 'me', targetUserId: 'author', reviewId: 'r1', bookingId: 'b1' });
  });

  it('rejects your own review and missing reviews; repeats return the open report', async () => {
    db.review.findUnique.mockResolvedValueOnce({ id: 'r1', authorId: 'me', bookingId: 'b1', subjectId: 'maker', booking: { creator: { userId: 'maker' } } });
    await expect(ReportService.create('me', { reviewId: 'r1', reason: 'SPAM' })).rejects.toThrow('own review');
    db.review.findUnique.mockResolvedValueOnce(null);
    await expect(ReportService.create('me', { reviewId: 'r9', reason: 'SPAM' })).rejects.toThrow('not found');
    db.review.findUnique.mockResolvedValueOnce({ id: 'r1', authorId: 'author', bookingId: 'b1', subjectId: 'maker', booking: { creator: { userId: 'maker' } } });
    db.report.findFirst.mockResolvedValueOnce({ id: 'old' });
    expect(await ReportService.create('me', { reviewId: 'r1', reason: 'SPAM' })).toEqual({ id: 'old' });
    expect(db.report.create).not.toHaveBeenCalled();
  });
});

describe('SAFE-02 emergency number', () => {
  it("uses the city's number when set", async () => {
    db.city.findFirst.mockResolvedValue({ name: 'London', emergencyNumber: '999' });
    expect(await emergencyNumber('u1', 'london')).toEqual({ number: '999', cityName: 'London', source: 'city' });
  });

  it("falls back to the user's home city, then DEFAULT_EMERGENCY_NUMBER", async () => {
    db.user.findUnique.mockResolvedValue({ homeCity: 'Nowhere' });
    db.city.findFirst.mockResolvedValue(null);
    expect(await emergencyNumber('u1')).toEqual({ number: '112', cityName: 'Nowhere', source: 'default' });
  });
});

describe('ADM-04 dispute detail', () => {
  it('returns check-in facts with the booking', async () => {
    const at = new Date('2026-01-01T10:00:00Z');
    db.booking.findUnique.mockResolvedValue({
      id: 'b1', startedAt: null, codeAttempts: 3, checkInLockedAt: at,
      events: [{ to: 'ON_THE_WAY', at }], messages: [], deliveries: [], ledger: [],
    });
    const b = await AdminService.bookingDetail('b1');
    expect(b.checkIn).toEqual({ onTheWayAt: at, startedAt: null, codeAttempts: 3, maxAttempts: 3, lockedAt: at });
    expect(db.booking.findUnique.mock.calls[0][0].include.messages.include.sender).toBeTruthy();
  });
});
