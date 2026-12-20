import httpStatus from 'http-status';
import { Prisma } from '../../../generated/prisma/client';
import { codedError } from '../../errors/AppError';
import { prisma } from '../../lib/prisma';

// Links between genres and people (ADR-0022). Only active genres count anywhere.

export const INVALID_GENRES = 'INVALID_GENRES';

export type GenreTag = { id: string; name: string };
type Db = Prisma.TransactionClient;

/** Nested select for a link list (creator or user): active genres only. */
export const GENRE_LINKS_SELECT = {
  where: { genre: { active: true } },
  select: { genre: { select: { id: true, name: true, position: true } } },
} as const;

type LinkRow = { genre: { id: string; name: string; position: number } };

/** Link rows to tags, by position then name. A mock or old row without links gives an empty list. */
export function tagsOf(links?: LinkRow[] | null): GenreTag[] {
  return [...(links ?? [])]
    .map((l) => l.genre)
    .sort((a, b) => a.position - b.position || a.name.localeCompare(b.name))
    .map((g) => ({ id: g.id, name: g.name }));
}

/** 400 INVALID_GENRES unless every id is a different, active genre. */
export async function assertActiveGenres(db: Db, ids: string[]): Promise<void> {
  const unique = new Set(ids);
  const found = unique.size === 0 ? 0 : await db.genre.count({ where: { id: { in: [...unique] }, active: true } });
  if (unique.size !== ids.length || found !== unique.size) {
    throw codedError(httpStatus.BAD_REQUEST, 'Pick genres from the list.', INVALID_GENRES);
  }
}

/** Replace the creator's active genres. Links to removed genres stay, so they can come back. Run inside a transaction. */
export async function replaceCreatorGenres(db: Db, creatorId: string, ids: string[]): Promise<void> {
  await assertActiveGenres(db, ids);
  await db.creatorGenre.deleteMany({ where: { creatorId, genre: { active: true } } });
  if (ids.length) await db.creatorGenre.createMany({ data: ids.map((genreId) => ({ creatorId, genreId })), skipDuplicates: true });
}

/** Replace the client's active genres. Run inside a transaction. */
export async function replaceUserGenres(db: Db, userId: string, ids: string[]): Promise<void> {
  await assertActiveGenres(db, ids);
  await db.userGenre.deleteMany({ where: { userId, genre: { active: true } } });
  if (ids.length) await db.userGenre.createMany({ data: ids.map((genreId) => ({ userId, genreId })), skipDuplicates: true });
}

/** Active genres the creator has picked. Setup readiness needs at least one. */
export const activeGenreCountForUser = (userId: string) =>
  prisma.creatorGenre.count({ where: { creator: { userId }, genre: { active: true } } });

// ----- search -----

const escapeLike = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`);

/** Whole words of a text, lower case, without "and". */
export function textWords(text: string): string[] {
  const words = text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w && w !== 'and');
  return [...new Set(words)].slice(0, 12);
}

/** Creator (alias cp) has an active genre among these ids. Any one matches. */
export const genreIdsSql = (ids: string[]): Prisma.Sql =>
  Prisma.sql`EXISTS (SELECT 1 FROM "creator_genres" cg JOIN "genres" g ON g."id" = cg."genreId" AND g."active" = true WHERE cg."creatorId" = cp."id" AND cg."genreId" = ANY(${ids}::text[]))`;

/**
 * Creator (alias cp) has an active genre that the text matches. Without case, the text equals or
 * starts (3 letters or more) the name, a word of the name or a close word; or a whole word of the
 * text equals a close word or a word of the name ("and" is ignored). The text is always a parameter.
 */
export function genreTextSql(text: string): Prisma.Sql | null {
  const t = text.trim().toLowerCase().slice(0, 200);
  if (!t) return null;
  const start = t.length >= 3 ? Prisma.sql` OR t.term LIKE ${`${escapeLike(t)}%`}` : Prisma.empty;
  const words = textWords(t);
  const wordHit = words.length ? Prisma.sql` OR t.term = ANY(${words}::text[])` : Prisma.empty;
  return Prisma.sql`EXISTS (SELECT 1 FROM "creator_genres" cg JOIN "genres" g ON g."id" = cg."genreId" AND g."active" = true
    WHERE cg."creatorId" = cp."id" AND EXISTS (
      SELECT 1 FROM unnest(ARRAY[lower(g."name")] || regexp_split_to_array(lower(g."name"), '[^[:alnum:]]+') || ARRAY(SELECT lower(x) FROM unnest(g."synonyms") x)) AS t(term)
      WHERE t.term <> '' AND (t.term = ${t}${start}${wordHit})))`;
}
