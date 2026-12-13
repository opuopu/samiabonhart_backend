import { z } from 'zod';
import { LOCKED_TAP_SOURCES } from './analytics.constant';

const lockedTap = z.object({
  body: z.object({ source: z.enum(LOCKED_TAP_SOURCES).optional() }).strict().optional().default({}),
});

export const AnalyticsValidation = { lockedTap };
