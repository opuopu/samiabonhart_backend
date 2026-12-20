import { z } from 'zod';
import { CODE_LENGTH, CODE_PURPOSE, PASSWORD_MIN_LENGTH, SELF_ROLES } from './auth.constant';

const email = z.string({ required_error: 'Email is required.' }).trim().email().max(254);
const password = z
  .string({ required_error: 'Password is required.' })
  .min(PASSWORD_MIN_LENGTH, `Password must be at least ${PASSWORD_MIN_LENGTH} characters.`)
  .max(128);
const code = z.string().regex(new RegExp(`^\\d{${CODE_LENGTH}}$`), 'Enter the 6-digit code.');

const signUp = z.object({ body: z.object({ email, password }) });
const verifyEmail = z.object({ body: z.object({ email, code }) });
const resendCode = z.object({
  body: z.object({
    email,
    purpose: z.enum([CODE_PURPOSE.verifyEmail, CODE_PURPOSE.resetPassword]).default(CODE_PURPOSE.verifyEmail),
  }),
});
const login = z.object({ body: z.object({ email, password: z.string().min(1).max(128) }) });
const forgotPassword = z.object({ body: z.object({ email }) });
const resetPassword = z.object({ body: z.object({ email, code, password }) });
const apple = z.object({
  body: z.object({ idToken: z.string().min(1).max(4096), nonce: z.string().max(256).optional() }),
});
const google = z.object({ body: z.object({ idToken: z.string().min(1).max(4096) }) });
const refresh = z.object({
  body: z.object({ refreshToken: z.string().max(4096).optional() }).optional(),
  // validateRequest copies parsed cookies back, so keep them in the schema.
  cookies: z.object({ refreshToken: z.string().max(4096).optional() }).passthrough().optional(),
});
const setHandle = z.object({ body: z.object({ handle: z.string().min(1).max(40) }) });
const setRole = z.object({ body: z.object({ role: z.enum(SELF_ROLES) }) });
const setBirthday = z.object({
  body: z.object({ birthday: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD.') }),
});
const challengeToken = z.string().min(1).max(2048);
const twoFactorSetup = z.object({ body: z.object({ challengeToken }) });
const twoFactorEnable = z.object({ body: z.object({ challengeToken, code }) });
// 6 digits from the app, or a recovery code like ABCDE-FGH23.
const twoFactorVerify = z.object({
  body: z.object({
    challengeToken,
    code: z.string().max(32).transform((c) => c.replace(/[\s-]/g, '').toUpperCase())
      .pipe(z.string().regex(/^(\d{6}|[A-Z2-7]{10})$/, 'Enter the 6-digit code or a recovery code.')),
  }),
});
const acceptTerms = z.object({ body: z.object({ termsVersion: z.string().trim().min(1).max(32) }) });

export const AuthValidation = {
  signUp,
  verifyEmail,
  resendCode,
  login,
  forgotPassword,
  resetPassword,
  apple,
  google,
  refresh,
  setHandle,
  setRole,
  setBirthday,
  acceptTerms,
  twoFactorSetup,
  twoFactorEnable,
  twoFactorVerify,
};
