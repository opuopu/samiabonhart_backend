import { prisma } from './prisma';

export type TWebhookProvider = 'stripe' | 'persona' | 'revenuecat' | 'job';

const isUniqueViolation = (err: unknown) => (err as { code?: string } | null)?.code === 'P2002';

/**
 * Handle a webhook event at most once (ADR-0006). The WebhookEvent row is inserted first;
 * a replay hits the primary key and returns `{ duplicate: true }` without running `fn`.
 * If `fn` throws, the row is removed so the provider's retry can run it again.
 */
export async function onceForEvent<T>(
  provider: TWebhookProvider,
  eventId: string,
  fn: () => Promise<T>,
): Promise<{ duplicate: true } | { duplicate: false; result: T }> {
  try {
    await prisma.webhookEvent.create({ data: { provider, id: eventId } });
  } catch (err) {
    if (isUniqueViolation(err)) return { duplicate: true };
    throw err;
  }
  try {
    return { duplicate: false, result: await fn() };
  } catch (err) {
    await prisma.webhookEvent.deleteMany({ where: { provider, id: eventId } }).catch(() => undefined);
    throw err;
  }
}
