import { z } from 'zod';

const send = z.object({ body: z.object({ body: z.string().trim().min(1).max(1000) }).strict() });

export const MeetupChatValidation = { send };
