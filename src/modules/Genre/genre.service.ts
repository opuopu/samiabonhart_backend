import httpStatus from 'http-status';
import AppError, { codedError } from '../../errors/AppError';
import { prisma } from '../../lib/prisma';
import { withAudit } from '../Admin/admin.audit';
import { creatorCityKeySql } from '../Admin/admin.gaps';
import { LIVE_SQL } from '../CreatorProfile/creatorLive';

export const GENRE_EXISTS = 'GENRE_EXISTS';

const isUniqueClash = (err: unknown) => (err as { code?: string } | null)?.code === 'P2002';
const exists = () => codedError(httpStatus.CONFLICT, 'This genre already exists.', GENRE_EXISTS);

/** "new york" -> "New York". The report groups cities by a lower case key. */
const showCity = (key: string) => key.replace(/(^|[\s\-'.])(\p{L})/gu, (_m, sep: string, ch: string) => sep + ch.toUpperCase());

/** GET /genres: active only, for the app. */
const listPublic = () =>
  prisma.genre.findMany({ where: { active: true }, select: { id: true, name: true, synonyms: true }, orderBy: [{ position: 'asc' }, { name: 'asc' }] });

/** GET /admin/genres: removed ones last, with counts of live creators and clients with an open account. */
async function listAdmin() {
  const [rows, creators, clients] = await Promise.all([
    prisma.genre.findMany({
      select: { id: true, name: true, synonyms: true, position: true, active: true },
      orderBy: [{ active: 'desc' }, { position: 'asc' }, { name: 'asc' }],
    }),
    prisma.$queryRaw<{ id: string; n: number }[]>`
      SELECT cg."genreId" AS "id", COUNT(*)::int AS "n"
      FROM "creator_genres" cg
      JOIN "creator_profiles" cp ON cp."id" = cg."creatorId"
      JOIN "users" u ON u."id" = cp."userId"
      WHERE ${LIVE_SQL} AND u."deletedAt" IS NULL GROUP BY cg."genreId"`,
    prisma.$queryRaw<{ id: string; n: number }[]>`
      SELECT ug."genreId" AS "id", COUNT(*)::int AS "n"
      FROM "user_genres" ug JOIN "users" u ON u."id" = ug."userId"
      WHERE u."role" IN ('CLIENT', 'BOTH') AND u."deletedAt" IS NULL GROUP BY ug."genreId"`,
  ]);
  const byId = (list: { id: string; n: number }[]) => new Map(list.map((r) => [r.id, Number(r.n)]));
  const c = byId(creators);
  const k = byId(clients);
  return rows.map((g) => ({ ...g, creators: c.get(g.id) ?? 0, clients: k.get(g.id) ?? 0 }));
}

/** POST /admin/genres: a removed genre with the same name comes back; an active one is a clash. */
async function create(adminId: string, input: { name: string; synonyms?: string[] }) {
  try {
    const old = await prisma.genre.findFirst({ where: { name: { equals: input.name, mode: 'insensitive' } } });
    if (old?.active) throw exists();
    if (old) {
      const data = { name: input.name, active: true, ...(input.synonyms ? { synonyms: input.synonyms } : {}) };
      const row = await withAudit(adminId, 'GENRE_RESTORE', `genre:${old.id}`, { name: input.name }, (tx) => tx.genre.update({ where: { id: old.id }, data }));
      return { created: false, row };
    }
    const last = await prisma.genre.aggregate({ _max: { position: true } });
    const data = { name: input.name, synonyms: input.synonyms ?? [], position: (last._max.position ?? 0) + 1 };
    const row = await withAudit(adminId, 'GENRE_CREATE', 'genre', { name: input.name }, (tx) => tx.genre.create({ data }));
    return { created: true, row };
  } catch (err) {
    if (isUniqueClash(err)) throw exists();
    throw err;
  }
}

/** PATCH /admin/genres/:id */
async function update(adminId: string, id: string, input: { name?: string; synonyms?: string[]; position?: number; active?: boolean }) {
  const found = await prisma.genre.findUnique({ where: { id }, select: { id: true } });
  if (!found) throw new AppError(httpStatus.NOT_FOUND, 'Genre not found');
  if (input.name) {
    const clash = await prisma.genre.findFirst({ where: { name: { equals: input.name, mode: 'insensitive' }, NOT: { id } }, select: { id: true } });
    if (clash) throw exists();
  }
  try {
    return await withAudit(adminId, 'GENRE_UPDATE', `genre:${id}`, input, (tx) => tx.genre.update({ where: { id }, data: input }));
  } catch (err) {
    if (isUniqueClash(err)) throw exists();
    throw err;
  }
}

/** GET /admin/genres/report: live creators per active genre and city (same city rule as the city counts). */
async function report() {
  const [genres, rows, without] = await Promise.all([
    prisma.genre.findMany({ where: { active: true }, select: { id: true, name: true }, orderBy: [{ position: 'asc' }, { name: 'asc' }] }),
    prisma.$queryRaw<{ id: string; city: string; creators: number }[]>`
      SELECT g."id", t."city", COUNT(*)::int AS "creators"
      FROM (
        SELECT cg."genreId", ${creatorCityKeySql} AS "city"
        FROM "creator_genres" cg
        JOIN "creator_profiles" cp ON cp."id" = cg."creatorId"
        JOIN "users" u ON u."id" = cp."userId"
        WHERE ${LIVE_SQL} AND u."deletedAt" IS NULL
      ) t JOIN "genres" g ON g."id" = t."genreId" AND g."active"
      GROUP BY g."id", t."city"`,
    prisma.$queryRaw<{ n: number }[]>`
      SELECT COUNT(*)::int AS "n"
      FROM "creator_profiles" cp JOIN "users" u ON u."id" = cp."userId"
      WHERE ${LIVE_SQL} AND u."deletedAt" IS NULL
        AND NOT EXISTS (SELECT 1 FROM "creator_genres" cg JOIN "genres" g ON g."id" = cg."genreId" AND g."active" WHERE cg."creatorId" = cp."id")`,
  ]);
  return {
    genres: genres.map((g) => {
      const mine = rows.filter((r) => r.id === g.id);
      const cities = mine
        .filter((r) => r.city !== '')
        .map((r) => ({ city: showCity(r.city), creators: Number(r.creators) }))
        .sort((a, b) => b.creators - a.creators || a.city.localeCompare(b.city));
      return { id: g.id, name: g.name, total: mine.reduce((n, r) => n + Number(r.creators), 0), cities };
    }),
    withoutGenre: Number(without[0]?.n ?? 0),
  };
}

export const GenreService = { listPublic, listAdmin, create, update, report };
