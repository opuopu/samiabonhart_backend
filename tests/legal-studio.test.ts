import { readFileSync } from 'fs';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// The approval window in the legal pages, and the Studio text that is served only while STUDIO_ENABLED is on.

const db = vi.hoisted(() => ({ legalPage: { findUnique: vi.fn() }, businessRule: { findMany: vi.fn() } }));
vi.mock('../src/lib/prisma', () => ({ prisma: db }));

import app from '../src/app';
import { BUSINESS_RULE_DEFAULTS } from '../src/lib/businessRuleKeys';
import { clearBusinessRuleCache } from '../src/lib/businessRules';
import { BOOKING_RULE_DEFAULTS } from '../src/modules/Booking/booking.constant';
import { withStudioText } from '../src/modules/Content/legalStudio';
import { ContentService } from '../src/modules/Content/content.service';

type TPage = { slug: string; version: string; body: string };
const pages: TPage[] = JSON.parse(readFileSync('prisma/legalPages.json', 'utf8'));
const studio = JSON.parse(readFileSync('prisma/legalStudio.json', 'utf8'));
const bodyOf = (slug: string) => pages.find((p) => p.slug === slug)!.body;
const headings = (body: string) => body.match(/^## .+$/gm) ?? [];
const sectionOf = (body: string, heading: string) => body.split(/^## /m).find((s) => s.startsWith(heading)) ?? '';

const switchTo = (value?: unknown) => {
  db.businessRule.findMany.mockResolvedValue(value === undefined ? [] : [{ key: 'STUDIO_ENABLED', value }]);
  clearBusinessRuleCache();
};
const served = async (slug: string): Promise<string> => (await request(app).get(`/api/v1/content/legal/${slug}`).expect(200)).body.data.body;

beforeEach(() => {
  db.legalPage.findUnique.mockImplementation(async ({ where }: any) => ({ ...pages.find((p) => p.slug === where.slug), publishedAt: new Date() }));
});

describe('approval window of 48 hours', () => {
  it('is the same in both rule defaults', () => {
    expect([BUSINESS_RULE_DEFAULTS.AUTO_RELEASE_HOURS.value, BOOKING_RULE_DEFAULTS.AUTO_RELEASE_HOURS]).toEqual([48, 48]);
  });

  it('is what the legal pages say', () => {
    for (const p of pages) expect(p.body, p.slug).not.toMatch(/72 hours|3 days/);
    expect(bodyOf('terms')).toContain('the Client has 48 hours to approve or raise an issue');
    expect(bodyOf('creator-terms')).toContain('The Client has 48 hours to approve or raise an issue');
    expect(bodyOf('refunds')).toContain('(or 48 hours pass after delivery)');
    expect(bodyOf('refunds')).toContain('within 48 hours of delivery');
    expect(bodyOf('refunds')).toContain('After delivery you have 48 hours to approve or report an issue');
    expect(bodyOf('refunds')).toContain('not reported within 48 hours is treated as accepted');
  });
});

describe('Studio text in the legal pages', () => {
  it('Studio off, or no switch yet: every page reads exactly as stored', async () => {
    for (const value of [false, undefined]) {
      switchTo(value);
      for (const p of pages) expect(await served(p.slug), p.slug).toBe(p.body);
    }
  });

  it('Studio on: the agreement has the new rule in place of the old one, and the Studio section', async () => {
    switchTo(true);
    const body = await served('creator-terms');
    const { rule, section } = studio['creator-terms'];
    expect(body).toContain(`## 9. Keep it in the app\n\n${rule.text}\n\n## 10. Trusted badge\n\n`);
    expect(body).not.toContain('You will not take Clients off the app to avoid the service fee');
    expect(body.endsWith(`## 14. Makora Studio\n\n${section.text}`)).toBe(true);
    expect(headings(body)).toEqual([...headings(bodyOf('creator-terms')), '## 14. Makora Studio']);
  });

  it('Studio on: the privacy policy has the Studio items in both lists, and the Studio section', async () => {
    switchTo(true);
    const body = await served('privacy');
    const [collected, providers] = studio.privacy.additions;
    expect(sectionOf(body, '1. Information we collect')).toContain(collected.text);
    expect(sectionOf(body, '4. Who we share it with')).toContain(providers.text);
    // Everything that was there stays.
    for (const line of bodyOf('privacy').split('\n\n')) expect(body).toContain(line);
    expect(body.endsWith(`## 11. Makora Studio\n\n${studio.privacy.section.text}`)).toBe(true);
  });

  it('Studio on: the other pages do not change', async () => {
    switchTo(true);
    for (const slug of ['terms', 'guidelines', 'refunds']) expect(await served(slug), slug).toBe(bodyOf(slug));
  });

  it('follows the switch both ways', async () => {
    const seen: boolean[] = [];
    for (const on of [true, false, true]) {
      switchTo(on);
      seen.push((await served('privacy')).includes('Makora Studio'));
    }
    expect(seen).toEqual([true, false, true]);
  });

  it('admins get the stored text, so saving never bakes the Studio text in', async () => {
    switchTo(true);
    expect((await ContentService.adminLegalBySlug('creator-terms')).body).toBe(bodyOf('creator-terms'));
  });

  it('works on pages an admin changed', () => {
    for (const slug of ['creator-terms', 'privacy']) {
      const once = withStudioText(slug, bodyOf(slug));
      expect(withStudioText(slug, once), slug).toBe(once); // pasted into the page by hand: not added twice
    }
    const { rule, section } = studio['creator-terms'];
    const crlf = withStudioText('creator-terms', '## Keep it in the app\r\n\r\nOld rule\r\n\r\n## Contact\r\n\r\nMail us');
    expect(crlf).not.toContain('Old rule');
    expect(crlf).toContain('## Contact\r\n\r\nMail us');
    expect(crlf.endsWith(`## Makora Studio\n\n${section.text}`)).toBe(true);
    // The rule section is gone or renamed: the new rule is still there.
    expect(withStudioText('creator-terms', '## 1. Intro\n\nHello')).toBe(
      `## 1. Intro\n\nHello\n\n## 2. Makora clients and your own clients\n\n${rule.text}\n\n## 3. Makora Studio\n\n${section.text}`,
    );
  });
});
