import express from 'express';
import rateLimit from 'express-rate-limit';
import auth, { optionalAuth } from '../../middlewares/auth';
import validateRequest from '../../middlewares/validateRequest';
import { AuthControllers } from './auth.controller';
import { AuthValidation } from './auth.validation';

const router = express.Router();

// Stricter limit on endpoints that send email or check passwords/codes.
const strict = rateLimit({
  windowMs: 15 * 60_000,
  limit: 30,
  standardHeaders: true,
  legacyHeaders: false,
  skip: () => process.env.NODE_ENV === 'test',
});

const anyUser = auth();

router.post('/signup', strict, validateRequest(AuthValidation.signUp), AuthControllers.signUp);
router.post('/verify-email', strict, validateRequest(AuthValidation.verifyEmail), AuthControllers.verifyEmail);
router.post('/resend-code', strict, validateRequest(AuthValidation.resendCode), AuthControllers.resendCode);
router.post('/login', strict, validateRequest(AuthValidation.login), AuthControllers.login);
// ADR-0021: second step for admin accounts.
router.post('/2fa/setup', strict, validateRequest(AuthValidation.twoFactorSetup), AuthControllers.twoFactorSetup);
router.post('/2fa/enable', strict, validateRequest(AuthValidation.twoFactorEnable), AuthControllers.twoFactorEnable);
router.post('/2fa/verify', strict, validateRequest(AuthValidation.twoFactorVerify), AuthControllers.twoFactorVerify);
router.post('/forgot-password', strict, validateRequest(AuthValidation.forgotPassword), AuthControllers.forgotPassword);
router.post('/reset-password', strict, validateRequest(AuthValidation.resetPassword), AuthControllers.resetPassword);
router.post('/reset-password-with-token', strict, validateRequest(AuthValidation.resetPasswordWithToken), AuthControllers.resetPasswordWithToken);
// AUTH-2: log in with a text code. Off (404) until the Twilio values are set; the app asks /config first.
router.get('/config', AuthControllers.config);
router.post('/sms/start', strict, validateRequest(AuthValidation.smsStart), AuthControllers.smsStart);
router.post('/sms/verify', strict, validateRequest(AuthValidation.smsVerify), AuthControllers.smsVerify);
router.post('/apple', strict, validateRequest(AuthValidation.apple), AuthControllers.apple);
router.post('/google', strict, validateRequest(AuthValidation.google), AuthControllers.google);
router.post('/refresh-token', validateRequest(AuthValidation.refresh), AuthControllers.refresh);
router.post('/logout', validateRequest(AuthValidation.refresh), AuthControllers.logout);

router.get('/handle-available', optionalAuth, AuthControllers.checkHandle);
router.get('/me', anyUser, AuthControllers.me);
router.patch('/me/handle', anyUser, validateRequest(AuthValidation.setHandle), AuthControllers.setHandle);
router.patch('/me/role', anyUser, validateRequest(AuthValidation.setRole), AuthControllers.setRole);
router.patch('/me/birthday', anyUser, validateRequest(AuthValidation.setBirthday), AuthControllers.setBirthday);
router.post('/me/accept-terms', anyUser, validateRequest(AuthValidation.acceptTerms), AuthControllers.acceptTerms);

// A number can log in by text only after its owner proved it here.
router.post('/me/phone/start', strict, anyUser, validateRequest(AuthValidation.smsStart), AuthControllers.phoneStart);
router.post('/me/phone/verify', strict, anyUser, validateRequest(AuthValidation.smsVerify), AuthControllers.phoneVerify);
router.delete('/me/phone', anyUser, AuthControllers.removePhone);

export const AuthRoutes = router;
