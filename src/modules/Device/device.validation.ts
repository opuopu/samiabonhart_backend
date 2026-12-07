import { z } from 'zod';

const register = z.object({
  body: z.object({
    pushToken: z.string().min(10).max(300),
    platform: z.enum(['ios', 'android']),
  }),
});

const remove = z.object({ body: z.object({ pushToken: z.string().min(10).max(300) }) });

export const DeviceValidation = { register, remove };
