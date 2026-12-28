import httpStatus from 'http-status';
import { prisma } from '../../lib/prisma';
import AppError from '../../errors/AppError';
import { LIVE_WHERE } from '../CreatorProfile/creatorLive';

/** Only live creators who turned on "Show my profile on the web". */
const publicCreatorWhere = {
  publicProfile: true,
  deletedAt: null,
  creator: { is: LIVE_WHERE },
} as const;

export const slugify = (name: string) =>
  name
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');

type Row = {
  handle: string;
  displayName: string | null;
  avatarUrl: string | null;
  bio: string;
  homeCity: string | null;
  creator: {
    displayName: string;
    bio: string;
    city: string | null;
    skills: string[];
    gearCamera: string | null;
    gearCameras: string[];
    gearCameraOther: string | null;
    gearModel: string | null;
    gear: string[];
    ratingSum: number;
    ratingCount: number;
    completedCount: number;
  } | null;
};

// No lat/lng, place name, email or payout data is ever selected.
const select = {
  handle: true,
  displayName: true,
  avatarUrl: true,
  bio: true,
  homeCity: true,
  creator: {
    select: {
      displayName: true, bio: true, city: true, skills: true, gearCamera: true, gearCameras: true, gearCameraOther: true, gearModel: true, gear: true, ratingSum: true, ratingCount: true, completedCount: true,
    },
  },
} as const;

const toCard = (u: Row) => ({
  name: u.creator?.displayName || u.displayName || u.handle,
  handle: u.handle,
  photo: u.avatarUrl,
  bio: u.creator?.bio || u.bio,
  tags: u.creator?.skills ?? [],
  gearCamera: u.creator?.gearCamera ?? null,
  gearCameras: u.creator?.gearCameras ?? [],
  gearCameraOther: u.creator?.gearCameraOther ?? null,
  gearModel: u.creator?.gearModel ?? null,
  gear: u.creator?.gear ?? [],
  rating: u.creator && u.creator.ratingCount > 0 ? Math.round((u.creator.ratingSum / u.creator.ratingCount) * 10) / 10 : null,
  sessionCount: u.creator?.completedCount ?? 0,
  city: u.creator?.city ?? u.homeCity ?? null,
});

const getCreator = async (handle: string) => {
  const user = await prisma.user.findFirst({
    where: { handle: handle.toLowerCase(), ...publicCreatorWhere },
    select,
  });
  if (!user) throw new AppError(httpStatus.NOT_FOUND, 'Profile not found');
  return toCard(user as Row);
};

const countInCity = (name: string) =>
  prisma.user.count({
    where: { ...publicCreatorWhere, creator: { is: { ...LIVE_WHERE, city: { equals: name, mode: 'insensitive' } } } },
  });

const listCities = async () => {
  const cities = await prisma.city.findMany({ where: { active: true }, orderBy: { name: 'asc' } });
  return Promise.all(
    cities.map(async (c) => ({ name: c.name, slug: slugify(c.name), country: c.country, creatorCount: await countInCity(c.name) })),
  );
};

const getCity = async (slug: string) => {
  const cities = await prisma.city.findMany({ where: { active: true } });
  const city = cities.find((c) => slugify(c.name) === slug.toLowerCase());
  if (!city) throw new AppError(httpStatus.NOT_FOUND, 'City not found');
  const where = {
    ...publicCreatorWhere,
    creator: { is: { ...LIVE_WHERE, city: { equals: city.name, mode: 'insensitive' } } },
  } as const;
  const [creatorCount, users] = await Promise.all([
    prisma.user.count({ where }),
    prisma.user.findMany({ where, select, orderBy: { createdAt: 'desc' }, take: 24 }),
  ]);
  return {
    name: city.name,
    slug: slugify(city.name),
    country: city.country,
    creatorCount,
    creators: (users as Row[]).map(toCard),
  };
};

/** Handles and city slugs for the web sitemap. */
const sitemap = async () => {
  const [users, cities] = await Promise.all([
    prisma.user.findMany({ where: publicCreatorWhere, select: { handle: true }, take: 5000 }),
    prisma.city.findMany({ where: { active: true }, select: { name: true } }),
  ]);
  return { handles: users.map((u) => u.handle), citySlugs: cities.map((c) => slugify(c.name)) };
};

export const PublicService = { getCreator, listCities, getCity, sitemap };
