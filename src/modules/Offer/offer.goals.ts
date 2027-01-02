import { Goal, Prisma } from '../../../generated/prisma/client';

// What an offer is good for ("Pics for my feed", "A Reel or TikTok", ...). One rule for every goal filter.
// 1. The goals the creator chose on the offer.
// 2. None chosen: the goals its own title and details name.
// 3. None named: the creator's skills and genres. Skills that name no goal at all count as photos and reels,
//    because that is what a session in person makes.
// The word lists are used by Postgres and by JavaScript, so they stay in the syntax both read the same way.

export const GOALS = ['PHOTO', 'REEL', 'TREND', 'VIRAL', 'EDIT', 'BIZ'] as const satisfies readonly Goal[];

const WORDS: Record<Goal, string> = {
  PHOTO: 'photo[a-z]*|pics?|pictures?|portraits?|headshots?|feed',
  // "Video editing" is an edit, not a reel.
  REEL: 'reels?|tiktoks?|videos?(?! edit)|videograph[a-z]*|shorts|clips?',
  TREND: 'trend[a-z]*|transitions?|danc[a-z]*|choreograph[a-z]*',
  VIRAL: 'viral|hooks?|scripts?',
  EDIT: 'edit|edits|editing|editor',
  BIZ: 'business[a-z]*|brand[a-z]*|ugc|products?|ads|marketing|commercials?|corporate|company',
};
const whole = (words: string) => `(^|[^a-z0-9])(${words})($|[^a-z0-9])`;
const pattern = (g: Goal) => whole(WORDS[g]);
const ANY = whole(GOALS.map((g) => WORDS[g]).join('|'));

/** A genre is a topic, so it only speaks for these goals. */
const FROM_GENRE: readonly Goal[] = ['TREND', 'VIRAL', 'BIZ'];
const BASIC: readonly Goal[] = ['PHOTO', 'REEL'];

const named = (text: string): Goal[] => GOALS.filter((g) => new RegExp(pattern(g)).test(text.toLowerCase()));

export type TGoalOffer = { title?: string | null; description?: string | null; goals?: Goal[]; format?: string | null };
export type TGoalCreator = { skills: string[]; genres: { name: string; synonyms: string[] }[] };

/** The goals an offer is found under. Same rule as goalSql. */
export function goalsOf(o: TGoalOffer, c: TGoalCreator): Goal[] {
  if (o.goals?.length) return o.goals;
  const own = named(`${o.title ?? ''} ${o.description ?? ''}`);
  if (own.length) return own;
  const skills = named(c.skills.join(' , '));
  const genres = named(c.genres.flatMap((g) => [g.name, ...g.synonyms]).join(' , '));
  const basic = skills.length === 0 && (o.format ?? 'IN_PERSON') === 'IN_PERSON';
  return GOALS.filter((g) => skills.includes(g) || (FROM_GENRE.includes(g) && genres.includes(g)) || (basic && BASIC.includes(g)));
}

/** SQL for "this offer (alias o) of this creator (alias cp) is good for the goal". Same rule as goalsOf. */
export function goalSql(goal: Goal): Prisma.Sql {
  const own = Prisma.sql`lower(o."title" || ' ' || COALESCE(o."description", ''))`;
  const skills = Prisma.sql`lower(COALESCE(array_to_string(cp."skills", ' , '), ''))`;
  const from = [Prisma.sql`${skills} ~ ${pattern(goal)}`];
  if (FROM_GENRE.includes(goal)) {
    from.push(Prisma.sql`EXISTS (SELECT 1 FROM "creator_genres" gg JOIN "genres" gn ON gn."id" = gg."genreId" AND gn."active" = true
      WHERE gg."creatorId" = cp."id" AND lower(gn."name" || ' , ' || array_to_string(gn."synonyms", ' , ')) ~ ${pattern(goal)})`);
  }
  if (BASIC.includes(goal)) from.push(Prisma.sql`(o."format" = 'IN_PERSON' AND NOT ${skills} ~ ${ANY})`);
  return Prisma.sql`(CASE
    WHEN COALESCE(cardinality(o."goals"), 0) > 0 THEN ${goal}::"Goal" = ANY(o."goals")
    WHEN ${own} ~ ${ANY} THEN ${own} ~ ${pattern(goal)}
    ELSE (${Prisma.join(from, ' OR ')}) END)`;
}
