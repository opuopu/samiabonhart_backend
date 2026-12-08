import { logger } from './logger';
import { notify } from './notify';

/**
 * Fire-and-forget notification (in-app row + push + email per the user's settings, NOTIF-01/02).
 * A failure is logged and never breaks the action that caused it. Types starting with
 * safety., payment., payout., policy., verification. or access. cannot be switched off by the user.
 */
export function tell(userId: string, type: string, payload: Record<string, unknown>, title: string, body: string): void {
  void notify(userId, type, payload, { title, body }).catch((err) => logger.warn({ err, type }, 'notification failed'));
}
