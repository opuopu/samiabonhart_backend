import { readFileSync } from 'fs';
import path from 'path';
import { BUSINESS_RULE_DEFAULTS } from './businessRuleKeys';
import { clearBusinessRuleCache } from './businessRules';
import { prisma } from './prisma';

type TLegalPage = { slug: string; title: string; version: string; body: string };

const CITIES = [
  // The three markets that are On (ADR-0025). Keep in step with migration 0031.
  { name: 'Miami', label: 'Miami-Dade', region: 'FL', country: 'US', lat: 25.76, lng: -80.19, signupOpen: true, signupRadiusMi: 25 },
  { name: 'Broward', region: 'FL', country: 'US', lat: 26.12, lng: -80.14, signupOpen: true, signupRadiusMi: 25 },
  { name: 'Palm Beach', region: 'FL', country: 'US', lat: 26.71, lng: -80.05, signupOpen: true, signupRadiusMi: 25 },
  { name: 'New York', country: 'US', lat: 40.71, lng: -74.01 },
  { name: 'Los Angeles', country: 'US', lat: 34.05, lng: -118.24 },
  { name: 'London', country: 'GB', lat: 51.51, lng: -0.13, currency: 'gbp', units: 'mi' },
  { name: 'Atlanta', country: 'US', lat: 33.75, lng: -84.39 },
];

/**
 * Add the rows the API cannot work without: business rules, legal pages and the first cities.
 * Runs on every start. Creates missing rows only; values an admin has changed are never touched.
 * Accounts are not created here (see prisma/seed.ts).
 */
export async function ensureReferenceData(): Promise<{ rules: number; legalPages: number; cities: number }> {
  const rules = await prisma.businessRule.createMany({
    data: Object.entries(BUSINESS_RULE_DEFAULTS).map(([key, { value, note }]) => ({ key, value: value as never, note })),
    skipDuplicates: true,
  });

  const pages: TLegalPage[] = JSON.parse(readFileSync(path.join(process.cwd(), 'prisma', 'legalPages.json'), 'utf8'));
  const legalPages = await prisma.legalPage.createMany({
    data: pages.map((p) => ({ ...p, publishedAt: new Date() })),
    skipDuplicates: true,
  });

  // Only on an empty table, so a city an admin removed does not come back.
  const cities = (await prisma.city.count()) === 0 ? await prisma.city.createMany({ data: CITIES }) : { count: 0 };

  clearBusinessRuleCache();
  return { rules: rules.count, legalPages: legalPages.count, cities: cities.count };
}
