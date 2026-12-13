import { z } from 'zod';

const date = z.coerce.date().refine((d) => !Number.isNaN(d.getTime()), { message: 'Use an ISO date' });

/** Query of GET /admin/metrics. */
export const metricsQuery = z.object({ from: date.optional(), to: date.optional() }).strict();
