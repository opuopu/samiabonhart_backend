/* eslint-disable no-unused-vars */
import { prisma } from '../../lib/prisma';

/*
 * Tables this module needs that are not in schema.prisma yet (see ADR / task report):
 *
 * model AuthCode {
 *   id        String    @id @default(uuid())
 *   email     String
 *   purpose   String    // VERIFY_EMAIL | RESET_PASSWORD
 *   codeHash  String
 *   attempts  Int       @default(0)
 *   expiresAt DateTime
 *   usedAt    DateTime?
 *   createdAt DateTime  @default(now())
 *   @@index([email, purpose])
 *   @@map("auth_codes")
 * }
 *
 * model RefreshToken {
 *   id        String    @id            // jti
 *   userId    String
 *   user      User      @relation(fields: [userId], references: [id], onDelete: Cascade)
 *   familyId  String
 *   tokenHash String
 *   expiresAt DateTime
 *   revokedAt DateTime?
 *   createdAt DateTime  @default(now())
 *   @@index([userId])
 *   @@index([familyId])
 *   @@map("refresh_tokens")
 * }
 *
 * Until the schema has them, access goes through this typed view of the client.
 */

export type TAuthCode = {
  id: string;
  email: string;
  purpose: string;
  codeHash: string;
  attempts: number;
  expiresAt: Date;
  usedAt: Date | null;
  createdAt: Date;
};

export type TRefreshToken = {
  id: string;
  userId: string;
  familyId: string;
  tokenHash: string;
  expiresAt: Date;
  revokedAt: Date | null;
  createdAt: Date;
};

type TWhere = Record<string, unknown>;

type TAuthDb = {
  authCode: {
    create(args: { data: Omit<TAuthCode, 'id' | 'createdAt' | 'attempts' | 'usedAt'> }): Promise<TAuthCode>;
    findFirst(args: { where: TWhere; orderBy?: TWhere }): Promise<TAuthCode | null>;
    update(args: { where: { id: string }; data: TWhere }): Promise<TAuthCode>;
    updateMany(args: { where: TWhere; data: TWhere }): Promise<{ count: number }>;
  };
  refreshToken: {
    create(args: { data: Omit<TRefreshToken, 'createdAt' | 'revokedAt'> }): Promise<TRefreshToken>;
    findUnique(args: { where: { id: string } }): Promise<TRefreshToken | null>;
    updateMany(args: { where: TWhere; data: TWhere }): Promise<{ count: number }>;
  };
};

export const authDb = prisma as unknown as TAuthDb;
