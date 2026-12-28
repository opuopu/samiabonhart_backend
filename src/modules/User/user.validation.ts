import { z } from 'zod';

export const createUserValidationSchema = z.object({
  body: z.object({
    displayName: z.string({ required_error: 'Name is required' }),
    handle: z.string({ required_error: 'Handle is required' }).min(3).max(30).regex(/^[a-z0-9_.]+$/),
    email: z.string({ required_error: 'Email is required' }).email(),
    password: z.string({ required_error: 'Password is required' }),
    role: z.enum(['CLIENT', 'CREATOR', 'BOTH', 'ADMIN']).optional(),
    avatarUrl: z.string().optional(),
  }),
});

export const updateUserValidationSchema = z.object({
  body: z.object({
    displayName: z.string().optional(),
    email: z.string().email().optional(),
    password: z.string().optional(),
    role: z.enum(['CLIENT', 'CREATOR', 'BOTH', 'ADMIN']).optional(),
    avatarUrl: z.string().optional(),
  }),
});

export const UserValidations = {
  createUserValidationSchema,
  updateUserValidationSchema,
};

export const deleteMeSchema = z.object({
  body: z
    .object({
      password: z.string().min(1).max(200).optional(),
      code: z.string().regex(/^\d{6}$/, 'Enter the 6-digit code').optional(),
      reason: z.string().max(500).optional(),
    })
    .default({}),
});
