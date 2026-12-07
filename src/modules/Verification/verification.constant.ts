/** Persona inquiry status -> our IdVerification status (ADR-0003). */
export const PERSONA_STATUS_MAP = {
  created: 'CREATED',
  pending: 'CREATED', // user opened the flow but has not submitted yet
  completed: 'PENDING', // submitted, waiting for the decision
  needs_review: 'PENDING',
  approved: 'APPROVED',
  declined: 'DECLINED',
  failed: 'NEEDS_RETRY',
  expired: 'EXPIRED',
} as const;

/** Event name fallback when the payload has no inquiry status. */
export const PERSONA_EVENT_MAP: Record<string, keyof typeof PERSONA_STATUS_MAP> = {
  'inquiry.created': 'created',
  'inquiry.started': 'pending',
  'inquiry.completed': 'completed',
  'inquiry.marked-for-review': 'needs_review',
  'inquiry.approved': 'approved',
  'inquiry.declined': 'declined',
  'inquiry.failed': 'failed',
  'inquiry.expired': 'expired',
};

export type TVerificationStatus = (typeof PERSONA_STATUS_MAP)[keyof typeof PERSONA_STATUS_MAP];

/** Plain-words reason shown on the "Needs another try" screen. */
export const FAIL_REASONS: Partial<Record<TVerificationStatus, string>> = {
  DECLINED: 'We could not confirm your ID. Try again with a clear photo of a valid ID in good light.',
  NEEDS_RETRY: 'The check did not finish. Please try again.',
  EXPIRED: 'The session timed out. Please start again.',
};

/** Statuses that end an inquiry. */
export const TERMINAL: TVerificationStatus[] = ['APPROVED', 'DECLINED', 'NEEDS_RETRY', 'EXPIRED'];

/** Allowed signature age (seconds) for Persona webhooks. */
export const PERSONA_SIGNATURE_TOLERANCE_SEC = 300;

export const PERSONA_API_BASE = 'https://withpersona.com/api/v1';
export const PERSONA_HOSTED_URL = 'https://withpersona.com/verify';
export const PERSONA_API_VERSION = '2023-01-05';
