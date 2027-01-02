import { readFileSync } from 'fs';
import path from 'path';
import { beforeEach, describe, expect, it } from 'vitest';
import { prisma } from './helpers';

// Migration 0037 on rows as they can be on a live database: what it changes, and what it leaves alone.

const root = path.join(__dirname, '..', '..', 'prisma');
const sql = readFileSync(path.join(root, 'migrations', '0037_approval_window_48h', 'migration.sql'), 'utf8');
const pages: { slug: string; title: string; version: string; body: string }[] = JSON.parse(readFileSync(path.join(root, 'legalPages.json'), 'utf8'));
const now = (slug: string) => pages.find((p) => p.slug === slug)!;

const migrate = async () => {
  for (const s of sql.replace(/^--.*$/gm, '').split(';').map((x) => x.trim()).filter(Boolean)) await prisma.$executeRawUnsafe(s);
};
const save = (slug: string, version: string, body: string) =>
  prisma.legalPage.create({ data: { slug, title: slug, version, body, publishedAt: new Date() } });
const read = async (slug: string) => {
  const { version, body } = await prisma.legalPage.findUniqueOrThrow({ where: { slug } });
  return { version, body };
};
const setRule = (key: string, value: unknown) => prisma.businessRule.update({ where: { key }, data: { value: value as never } });
const ruleOf = async (key: string) => (await prisma.businessRule.findUniqueOrThrow({ where: { key } })).value;

/** Version 1.2 of a page, as it was created before this change. */
const before = (slug: string) =>
  now(slug).body
    .replace('January 2027', 'December 2026')
    .replace(/48 hours to (approve)/g, '3 days (72 hours) to $1')
    .replace('within 48 hours of delivery', 'within 3 days (72 hours) of delivery')
    .replace('not reported within 48 hours', 'not reported within 3 days (72 hours)')
    .replace('(or 48 hours pass after delivery)', '(or 3 days pass after delivery)');

beforeEach(async () => {
  await prisma.legalPage.deleteMany();
});

describe('migration 0037', () => {
  it('changes the rule only where it is 72', async () => {
    for (const [stored, after] of [[72, 48], ['72', 48], [48, 48], [96, 96], [24, 24]]) {
      await setRule('AUTO_RELEASE_HOURS', stored);
      await migrate();
      expect(await ruleOf('AUTO_RELEASE_HOURS'), String(stored)).toBe(after);
    }
    const other = await ruleOf('CANCEL_FREE_WINDOW_HOURS');
    await setRule('CANCEL_FREE_WINDOW_HOURS', 72);
    await migrate();
    expect(await ruleOf('CANCEL_FREE_WINDOW_HOURS')).toBe(72);
    await setRule('CANCEL_FREE_WINDOW_HOURS', other);
  });

  it('brings pages of version 1.2 to the new text, and a second run changes nothing', async () => {
    for (const slug of ['terms', 'creator-terms', 'refunds']) await save(slug, '1.2', before(slug));
    for (let run = 0; run < 2; run++) {
      await migrate();
      for (const slug of ['terms', 'creator-terms', 'refunds']) expect(await read(slug), slug).toEqual({ version: '1.3', body: now(slug).body });
    }
  });

  it('leaves older pages that already say 48 hours, and other slugs, as they are', async () => {
    const old = 'Last updated: December 2026. The Client has 48 hours to approve or raise an issue. Cancel 48 hours or more before.';
    const own = 'Chat offers stay open for 3 days (72 hours) to approve.';
    await save('terms', '1.1', old);
    await save('guidelines', '1.1', own);
    await migrate();
    expect(await read('terms')).toEqual({ version: '1.1', body: old });
    expect(await read('guidelines')).toEqual({ version: '1.1', body: own });
  });

  it('keeps what an admin wrote around the changed words, and their version', async () => {
    await save('refunds', '2.0', 'Our own intro. A chat offer stays open for 3 days (72 hours). After delivery you have 3 days (72 hours) to approve or report an issue.');
    await migrate();
    expect(await read('refunds')).toEqual({
      version: '2.0', body: 'Our own intro. A chat offer stays open for 3 days (72 hours). After delivery you have 48 hours to approve or report an issue.',
    });
  });
});
