import { NextFunction, Request, Response } from 'express';
import httpStatus from 'http-status';
import jwt, { JwtPayload } from 'jsonwebtoken';
import config from '../config';
import AppError from '../errors/AppError';
import { prisma } from '../lib/prisma';
import { adminSessionValid } from '../modules/Auth/auth.twoFactor';
import catchAsync from '../utils/catchAsync';
import { USER_ROLE } from './../modules/User/user.utils';

type TRole = (typeof USER_ROLE)[keyof typeof USER_ROLE];

const readBearer = (req: Request): string | null => {
  const header = req.headers.authorization;
  if (!header) return null;
  return header.startsWith('Bearer ') ? header.slice(7).trim() : header.trim();
};

/** Verifies the access token and loads the user. Returns null when there is no usable token. */
export const resolveUser = async (token: string) => {
  let decoded: JwtPayload;
  try {
    decoded = jwt.verify(token, config.jwt_access_secret as string) as JwtPayload;
  } catch {
    return null;
  }
  if (!decoded.id) return null;
  const user = await prisma.user.findUnique({
    where: { id: decoded.id as string },
    select: { id: true, email: true, role: true, deletedAt: true, suspendedAt: true },
  });
  if (!user || user.deletedAt || user.suspendedAt) return null;
  // ADR-0021: an admin token counts only while the two-step setup it was opened with is in place.
  if (user.role === USER_ROLE.admin && !(await adminSessionValid(user.email, decoded.mfa))) return null;
  return { id: user.id, email: user.email, role: user.role as string };
};

/** BOTH covers CLIENT and CREATOR routes. */
const hasRole = (role: string, required: TRole[]) =>
  required.length === 0 ||
  required.includes(role as TRole) ||
  (role === USER_ROLE.both &&
    (required.includes(USER_ROLE.client) || required.includes(USER_ROLE.creator)));

/** Require a logged-in user. With roles given, the user must have one of them. */
const auth = (...requiredRoles: TRole[]) =>
  catchAsync(async (req: Request, res: Response, next: NextFunction) => {
    const token = readBearer(req);
    const user = token ? await resolveUser(token) : null;
    if (!user) throw new AppError(httpStatus.UNAUTHORIZED, 'You are not authorized!');
    if (!hasRole(user.role, requiredRoles)) {
      throw new AppError(httpStatus.FORBIDDEN, 'You do not have access to this.');
    }
    req.user = user;
    next();
  });

/** Sets req.user when a valid token is sent; otherwise continues as a guest. */
export const optionalAuth = catchAsync(async (req: Request, res: Response, next: NextFunction) => {
  const token = readBearer(req);
  const user = token ? await resolveUser(token) : null;
  if (user) req.user = user;
  next();
});

export default auth;
