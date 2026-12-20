import type { Prisma, SignupSource } from '../../../generated/prisma/client';

/** Which code brought the person here (ADR-0021). The first code wins, so it is written only while still NONE. */
export async function markSignupSource(tx: Prisma.TransactionClient, userId: string, source: Exclude<SignupSource, 'NONE'>) {
  await tx.user.updateMany({ where: { id: userId, signupSource: 'NONE' }, data: { signupSource: source } });
}
