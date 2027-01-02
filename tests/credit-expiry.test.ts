import { beforeEach, describe, expect, it, vi } from 'vitest';
import { makeDb } from './booking/fakes';

const h = vi.hoisted(() => ({ db: null as any }));
vi.mock('../src/lib/prisma', () => ({ prisma: new Proxy({}, { get: (_t, k) => h.db[k] }) }));
vi.mock('../src/lib/notify', () => ({ notify: vi.fn().mockResolvedValue(null) }));

import { clearBusinessRuleCache } from '../src/lib/businessRules';
import { dayText } from '../src/lib/dateText';
import { notify } from '../src/lib/notify';
import { runCreditExpiry, runCreditExpiryReminders } from '../src/jobs/creditJobs';
import { creditBalance, creditSummary, getWallet, grantCredit, spendCredit } from '../src/modules/Credit/credit.service';

const U = 'user-1';
const DAY = 86_400_000;
const now = new Date('2026-12-09T12:00:00Z');
const at = (days: number) => new Date(now.getTime() + days * DAY);
const grants = () => h.db.creditEntry.rows.filter((r: any) => r.amountCents > 0);

async function grant(amountCents: number, expiresInDays: number) {
  return h.db.creditEntry.create({
    data: { userId: U, amountCents, remainingCents: amountCents, reason: 'gift', expiresAt: at(expiresInDays) },
  });
}

beforeEach(() => {
  h.db = makeDb();
  clearBusinessRuleCache();
  vi.mocked(notify).mockClear();
});

describe('grants', () => {
  it('every grant expires CREDIT_EXPIRY_DAYS (365) after issue with the full amount unspent', async () => {
    const g = await grantCredit(h.db, { userId: U, amountCents: 500, reason: 'invite' }, now);
    expect(g).toMatchObject({ amountCents: 500, remainingCents: 500 });
    expect(g.expiresAt.getTime()).toBe(now.getTime() + 365 * DAY);
  });

  it('rejects non-integer or non-positive cents', async () => {
    await expect(grantCredit(h.db, { userId: U, amountCents: 1.5, reason: 'x' }, now)).rejects.toThrow('integer cents');
    await expect(grantCredit(h.db, { userId: U, amountCents: 0, reason: 'x' }, now)).rejects.toThrow('integer cents');
  });
});

describe('spend (FIFO)', () => {
  it('uses the soonest-expiring grant first', async () => {
    const late = await grant(1000, 200);
    const soon = await grant(300, 10);
    const mid = await grant(500, 50);
    await spendCredit(h.db, U, 600, { reason: 'booking:spend', bookingId: 'b1' }, now);
    const left = (id: string) => h.db.creditEntry.rows.find((r: any) => r.id === id).remainingCents;
    expect([left(soon.id), left(mid.id), left(late.id)]).toEqual([0, 200, 1000]);
    expect(await creditBalance(h.db, U, now)).toBe(1200);
    const spend = h.db.creditEntry.rows.find((r: any) => r.amountCents < 0);
    expect(spend).toMatchObject({ amountCents: -600, reason: 'booking:spend', bookingId: 'b1' });
  });

  it('never spends expired credit and refuses to overdraw', async () => {
    await grant(1000, -1);
    await grant(200, 10);
    await expect(spendCredit(h.db, U, 300, { reason: 'booking:spend' }, now)).rejects.toThrow('credit changed');
    expect(h.db.creditEntry.rows.some((r: any) => r.amountCents < 0)).toBe(false);
  });

  it('two spends at once cannot overdraw one grant', async () => {
    await grant(1000, 30);
    const results = await Promise.allSettled([
      spendCredit(h.db, U, 800, { reason: 'a' }, now),
      spendCredit(h.db, U, 800, { reason: 'b' }, now),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(await creditBalance(h.db, U, now)).toBe(200);
    expect(h.db.creditEntry.rows.filter((r: any) => r.amountCents < 0)).toHaveLength(1);
  });

  it('a grant changed after it was read fails the spend with 409', async () => {
    await grant(1000, 30);
    const realFind = h.db.creditEntry.findMany;
    h.db.creditEntry.findMany = async (args: any) => {
      const rows = await realFind(args);
      h.db.creditEntry.findMany = realFind;
      await spendCredit(h.db, U, 100, { reason: 'other' }, now); // another transaction wins the row
      return rows;
    };
    await expect(spendCredit(h.db, U, 950, { reason: 'mine' }, now)).rejects.toMatchObject({ statusCode: 409 });
    expect(await creditBalance(h.db, U, now)).toBe(900);
  });
});

describe('balance', () => {
  it('excludes expired grants and shows the next expiry', async () => {
    await grant(700, -2);
    await grant(300, 20);
    await grant(200, 20);
    await grant(900, 100);
    expect(await creditSummary(h.db, U, now)).toEqual({ balanceCents: 1400, nextExpiry: { amountCents: 500, expiresAt: at(20) } });
  });

  it('nextExpiry is null with no live credit', async () => {
    await grant(700, -2);
    const w = await getWallet(U, now);
    expect(w).toMatchObject({ balanceCents: 0, nextExpiry: null });
  });
});

describe('expiry job', () => {
  it('writes off what is left on expired grants once', async () => {
    const g = await grant(1000, -1);
    await spendCredit(h.db, U, 0 + 400, { reason: 'spend' }, at(-5)); // spent while still valid
    await grant(500, 10);
    expect(await runCreditExpiry(now)).toBe(1);
    const row = h.db.creditEntry.rows.find((r: any) => r.id === g.id);
    expect(row.remainingCents).toBe(0);
    const off = h.db.creditEntry.rows.filter((r: any) => r.reason === 'EXPIRED');
    expect(off).toHaveLength(1);
    expect(off[0]).toMatchObject({ userId: U, amountCents: -600 });
    const led = h.db.ledgerEntry.rows.filter((r: any) => r.kind === 'CREDIT_EXPIRE');
    expect(led).toHaveLength(1);
    expect(led[0]).toMatchObject({ userId: U, amountCents: 600, idempotencyKey: `credit-expire:${g.id}` });
    expect(await runCreditExpiry(now)).toBe(0);
    expect(await creditBalance(h.db, U, now)).toBe(500);
  });

  it('reminds once, CREDIT_EXPIRY_REMINDER_DAYS (30) before expiry', async () => {
    await grant(300, 20);
    await grant(200, 25);
    await grant(900, 100); // too far out
    expect(await runCreditExpiryReminders(now)).toBe(1);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(vi.mocked(notify).mock.calls[0][2]).toEqual({
      amountCents: 500, expiresAt: at(20).toISOString(),
      // The app shows the day in the phone's own zone; the text must be the one in the message.
      when: { at: at(20).toISOString(), text: dayText(at(20)), dateOnly: true },
    });
    expect(vi.mocked(notify).mock.calls[0][3]?.body).toContain(dayText(at(20)));
    expect(grants().filter((r: any) => r.reminderAt).length).toBe(2);
    expect(await runCreditExpiryReminders(now)).toBe(0);
  });
});
