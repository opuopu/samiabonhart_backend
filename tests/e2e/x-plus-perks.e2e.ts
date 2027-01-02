import { readFileSync } from 'fs';
import path from 'path';
import { afterAll, describe, expect, it } from 'vitest';
import { BUSINESS_RULE_DEFAULTS } from '../../src/lib/businessRuleKeys';
import { assertBusinessRule } from '../../src/modules/Admin/admin.ruleChecks';
import { prisma } from './helpers';

// Migration 0042 on lists as they can be on a live database.

const sql = readFileSync(path.join(__dirname, '..', '..', 'prisma', 'migrations', '0042_plus_perks_names', 'migration.sql'), 'utf8');
const key = 'PLUS_PERKS';
const ALL = BUSINESS_RULE_DEFAULTS[key].value as string[];
const save = (value: unknown) => prisma.businessRule.upsert({ where: { key }, create: { key, value: value as never }, update: { value: value as never } });
const read = () => prisma.businessRule.findUniqueOrThrow({ where: { key } });

afterAll(() => save(ALL));

describe('migration 0042', () => {
  it.each([
    ['the old list', ['RADIUS_100', ...ALL.slice(1)], ALL],
    ['order and choice stay', ['MEETUPS', 'RADIUS_100', 'FEATURED'], ['MEETUPS', 'RADIUS_ANYWHERE', 'FEATURED']],
    ['old and new name together', ['RADIUS_ANYWHERE', 'MEETUPS', 'RADIUS_100'], ['RADIUS_ANYWHERE', 'MEETUPS']],
    ['an unknown name', ['OTHER_CITIES', 'GONE', 7], ['OTHER_CITIES']],
    ['only unknown names', ['GONE'], ALL],
  ])('%s', async (_name, stored, after) => {
    await save(stored);
    await prisma.$executeRawUnsafe(sql);
    expect((await read()).value).toEqual(after);
    await assertBusinessRule(key, after); // can be saved again
  });

  it('a right list, a second run and every other rule stay untouched', async () => {
    await save(['MEETUPS', 'FEATURED']);
    const before = await prisma.businessRule.findMany({ orderBy: { key: 'asc' } });
    expect(await prisma.$executeRawUnsafe(sql)).toBe(0);
    expect(await prisma.businessRule.findMany({ orderBy: { key: 'asc' } })).toEqual(before);
    await save(['RADIUS_100']);
    expect(await prisma.$executeRawUnsafe(sql)).toBe(1);
    expect(await prisma.$executeRawUnsafe(sql)).toBe(0);
  });
});
