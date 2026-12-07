import { z } from 'zod';

const redeem = z.object({ body: z.object({ code: z.string().trim().min(4).max(32) }).strict() });

export const InviteValidation = { redeem };
