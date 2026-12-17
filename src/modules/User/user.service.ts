import config from '../../config';
import { prisma } from '../../lib/prisma';
import { UserSearchableFields } from './user.constant';
import bcryptJs from 'bcryptjs';
import { Prisma } from '../../../generated/prisma/client';

export type TUserPayload = {
  displayName: string;
  handle: string;
  email: string;
  password: string;
  role?: 'CLIENT' | 'CREATOR' | 'BOTH' | 'ADMIN';
  avatarUrl?: string;
};

// The password hash never leaves the server, not even for admins.
const omit = { passwordHash: true } as const;

const createUser = async (user: TUserPayload) => {
  const hashedPassword = await bcryptJs.hash(
    user.password,
    Number(config.bcrypt_salt_rounds),
  );

  return await prisma.user.create({
    data: {
      displayName: user.displayName,
      handle: user.handle.toLowerCase(),
      email: user.email.toLowerCase(),
      passwordHash: hashedPassword,
      role: user.role || 'CLIENT',
      avatarUrl: user.avatarUrl,
    },
    omit,
  });
};

const findUserById = async (userId: string) => {
  return await prisma.user.findUnique({
    where: { id: userId },
    omit,
  });
};

const getAllUsers = async (query: Record<string, unknown>) => {
  const page = Number(query.page) || 1;
  const limit = Number(query.limit) || 10;
  const skip = (page - 1) * limit;
  const searchTerm = query.searchTerm as string | undefined;
  const sortBy = (query.sortBy as string) || 'createdAt';
  const sortOrder = (query.sortOrder as 'asc' | 'desc') || 'desc';

  // Build where clause
  const whereConditions: Prisma.UserWhereInput[] = [];

  // Search functionality
  if (searchTerm) {
    whereConditions.push({
      OR: UserSearchableFields.map((field) => ({
        [field]: {
          contains: searchTerm,
          mode: 'insensitive' as Prisma.QueryMode,
        },
      })),
    });
  }

  // Filter by other fields (excluding pagination & search params)
  const excludeFields = ['searchTerm', 'page', 'limit', 'sortBy', 'sortOrder', 'fields'];
  const filterData = Object.fromEntries(
    Object.entries(query).filter(([key]) => !excludeFields.includes(key)),
  );

  if (Object.keys(filterData).length > 0) {
    whereConditions.push(filterData as Prisma.UserWhereInput);
  }

  const whereClause: Prisma.UserWhereInput =
    whereConditions.length > 0 ? { AND: whereConditions } : {};

  // Execute query
  const [result, total] = await Promise.all([
    prisma.user.findMany({
      where: whereClause,
      skip,
      take: limit,
      orderBy: { [sortBy]: sortOrder },
      omit,
    }),
    prisma.user.count({ where: whereClause }),
  ]);

  return {
    meta: {
      page,
      limit,
      total,
      totalPage: Math.ceil(total / limit),
    },
    data: result,
  };
};

const updateUserById = async (userId: string, payload: Partial<TUserPayload>) => {
  const result = await prisma.user.update({
    where: { id: userId },
    data: {
      displayName: payload.displayName,
      role: payload.role,
      avatarUrl: payload.avatarUrl,
      email: payload.email?.toLowerCase(),
      handle: payload.handle?.toLowerCase(),
      passwordHash: payload.password
        ? await bcryptJs.hash(payload.password, Number(config.bcrypt_salt_rounds))
        : undefined,
    },
    omit,
  });
  return result;
};

const deleteUserById = async (userId: string) => {
  const result = await prisma.user.delete({
    where: { id: userId },
  });
  return result;
};

export const UserService = {
  createUser,
  findUserById,
  getAllUsers,
  updateUserById,
  deleteUserById,
};
