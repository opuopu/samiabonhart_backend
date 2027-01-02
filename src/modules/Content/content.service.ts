import httpStatus from 'http-status';
import AppError from '../../errors/AppError';
import { prisma } from '../../lib/prisma';
import { ruleBool } from '../../lib/ruleNumber';
import { withAudit } from '../Admin/admin.audit';
import { hasStudioText, withStudioText } from './legalStudio';

const notFound = (what: string) => new AppError(httpStatus.NOT_FOUND, `${what} not found`);
type D = Record<string, unknown>;

const legalData = (d: D) => {
  const { published, ...rest } = d;
  return { ...rest, ...(published === undefined ? {} : { publishedAt: published ? new Date() : null }) };
};

export const ContentService = {
  // ----- public -----
  listIdeas: (goal?: string) =>
    prisma.idea.findMany({
      where: { published: true, ...(goal ? { goal: goal as never } : {}) },
      orderBy: [{ order: 'asc' }, { createdAt: 'desc' }],
    }),
  listPerks: () =>
    prisma.perk.findMany({
      where: { published: true, OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }] },
      orderBy: { createdAt: 'desc' },
    }),
  async legalBySlug(slug: string) {
    const page = await prisma.legalPage.findUnique({ where: { slug } });
    if (!page || !page.publishedAt) throw notFound('Page');
    // Only the served page has the Studio text; admins edit the stored one.
    if (!hasStudioText(slug) || !(await ruleBool('STUDIO_ENABLED'))) return page;
    return { ...page, body: withStudioText(slug, page.body) };
  },

  // ----- admin: ideas -----
  adminIdeas: () => prisma.idea.findMany({ orderBy: [{ order: 'asc' }, { createdAt: 'desc' }] }),
  createIdea: (adminId: string, d: D) =>
    withAudit(adminId, 'IDEA_CREATE', `idea:${d.title}`, undefined, (tx) => tx.idea.create({ data: d as never })),
  updateIdea: (adminId: string, id: string, d: D) =>
    withAudit(adminId, 'IDEA_UPDATE', `idea:${id}`, undefined, (tx) => tx.idea.update({ where: { id }, data: d as never })),
  deleteIdea: (adminId: string, id: string) =>
    withAudit(adminId, 'IDEA_DELETE', `idea:${id}`, undefined, (tx) => tx.idea.delete({ where: { id } })),

  // ----- admin: perks -----
  adminPerks: () => prisma.perk.findMany({ orderBy: { createdAt: 'desc' } }),
  createPerk: (adminId: string, d: D) =>
    withAudit(adminId, 'PERK_CREATE', `perk:${d.title}`, undefined, (tx) => tx.perk.create({ data: d as never })),
  updatePerk: (adminId: string, id: string, d: D) =>
    withAudit(adminId, 'PERK_UPDATE', `perk:${id}`, undefined, (tx) => tx.perk.update({ where: { id }, data: d as never })),
  deletePerk: (adminId: string, id: string) =>
    withAudit(adminId, 'PERK_DELETE', `perk:${id}`, undefined, (tx) => tx.perk.delete({ where: { id } })),

  // ----- admin: legal -----
  adminLegal: () => prisma.legalPage.findMany({ orderBy: { slug: 'asc' } }),
  async adminLegalBySlug(slug: string) {
    const page = await prisma.legalPage.findUnique({ where: { slug } });
    if (!page) throw notFound('Page');
    return page;
  },
  createLegal: (adminId: string, d: D) =>
    withAudit(adminId, 'LEGAL_CREATE', `legal:${d.slug}`, undefined, (tx) => tx.legalPage.create({ data: legalData(d) as never })),
  async updateLegal(adminId: string, slug: string, d: D) {
    const existing = await prisma.legalPage.findUnique({ where: { slug } });
    if (!existing) throw notFound('Page');
    return withAudit(adminId, 'LEGAL_UPDATE', `legal:${slug}`, { version: d.version }, (tx) =>
      tx.legalPage.update({ where: { slug }, data: legalData(d) as never }),
    );
  },
};
