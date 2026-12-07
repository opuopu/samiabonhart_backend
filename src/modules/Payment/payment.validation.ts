import { z } from 'zod';

export const tipSchema = z.object({
  body: z.object({ bookingId: z.string().uuid() }),
});
