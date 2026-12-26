import { CookieOptions, Request, Response } from 'express';
import httpStatus from 'http-status';
import config from '../../config';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import { CLIENT_HEADER, REFRESH_COOKIE, REFRESH_COOKIE_PATH } from './auth.constant';
import { AuthServices } from './auth.service';

const isProd = () => config.NODE_ENV === 'production';

const cookieOptions = (): CookieOptions => ({
  httpOnly: true,
  secure: isProd(),
  sameSite: isProd() ? 'none' : 'lax',
  path: REFRESH_COOKIE_PATH,
});

const isMobile = (req: Request) => req.get(CLIENT_HEADER)?.toLowerCase() === 'mobile';

type TSession = { accessToken: string; refreshToken: string; user: unknown; isNew?: boolean; recoveryCodes?: string[] };

/** Sets the refresh cookie; mobile apps also get the refresh token in the body. */
const sendSession = (req: Request, res: Response, session: TSession, message: string) => {
  const maxAge = 30 * 24 * 60 * 60 * 1000;
  res.cookie(REFRESH_COOKIE, session.refreshToken, { ...cookieOptions(), maxAge });
  const { refreshToken, ...rest } = session;
  sendResponse(res, {
    statusCode: httpStatus.OK,
    success: true,
    message,
    data: isMobile(req) ? { ...rest, refreshToken } : rest,
  });
};

const ok = (res: Response, message: string, data: unknown = null, statusCode: number = httpStatus.OK) =>
  sendResponse(res, { statusCode, success: true, message, data });

const readRefresh = (req: Request): string | undefined =>
  req.cookies?.[REFRESH_COOKIE] || req.body?.refreshToken;

export const AuthControllers = {
  signUp: catchAsync(async (req, res) => {
    const data = await AuthServices.signUp(req.body);
    ok(res, data.emailSent ? 'We sent a 6-digit code to your email.' : "We couldn't send the code. Tap Resend.", data, httpStatus.CREATED);
  }),
  verifyEmail: catchAsync(async (req, res) => {
    sendSession(req, res, await AuthServices.verifyEmail(req.body), 'Email verified.');
  }),
  resendCode: catchAsync(async (req, res) => {
    await AuthServices.resendCode(req.body);
    ok(res, 'If the email can get a code, we sent one.');
  }),
  login: catchAsync(async (req, res) => {
    const result = await AuthServices.login(req.body);
    // Admins get no session and no cookie here, only the token for the second step.
    if ('twoFactor' in result) return ok(res, 'Two-step verification needed.', result);
    sendSession(req, res, result, 'Logged in.');
  }),
  twoFactorSetup: catchAsync(async (req, res) => {
    res.set('Cache-Control', 'no-store');
    ok(res, 'Add this key to your authenticator app.', await AuthServices.setupTwoFactor(req.body.challengeToken));
  }),
  twoFactorEnable: catchAsync(async (req, res) => {
    res.set('Cache-Control', 'no-store');
    sendSession(req, res, await AuthServices.twoFactorEnable(req.body), 'Two-step verification is on.');
  }),
  twoFactorVerify: catchAsync(async (req, res) => {
    sendSession(req, res, await AuthServices.twoFactorVerify(req.body), 'Logged in.');
  }),
  forgotPassword: catchAsync(async (req, res) => {
    await AuthServices.forgotPassword(req.body);
    ok(res, 'If an account exists, we sent a reset link.');
  }),
  resetPasswordWithToken: catchAsync(async (req, res) => {
    await AuthServices.resetPasswordWithToken(req.body);
    ok(res, 'Password changed. Please log in.');
  }),
  config: catchAsync(async (_req, res) => {
    ok(res, 'Sign-in options.', AuthServices.authConfig());
  }),
  smsStart: catchAsync(async (req, res) => {
    await AuthServices.smsLoginStart(req.body, req.ip);
    ok(res, 'If this number can log in, we sent a 6-digit code.');
  }),
  smsVerify: catchAsync(async (req, res) => {
    sendSession(req, res, await AuthServices.smsLoginVerify(req.body), 'Logged in.');
  }),
  phoneStart: catchAsync(async (req, res) => {
    await AuthServices.phoneStart(req.user.id, req.body, req.ip);
    ok(res, 'We sent a 6-digit code to this number.');
  }),
  phoneVerify: catchAsync(async (req, res) => {
    ok(res, 'Mobile number saved.', await AuthServices.phoneVerify(req.user.id, req.body));
  }),
  removePhone: catchAsync(async (req, res) => {
    ok(res, 'Mobile number removed.', await AuthServices.removePhone(req.user.id));
  }),
  resetPassword: catchAsync(async (req, res) => {
    await AuthServices.resetPassword(req.body);
    ok(res, 'Password changed. Please log in.');
  }),
  apple: catchAsync(async (req, res) => {
    sendSession(req, res, await AuthServices.appleSignIn(req.body), 'Signed in with Apple.');
  }),
  google: catchAsync(async (req, res) => {
    sendSession(req, res, await AuthServices.googleSignIn(req.body), 'Signed in with Google.');
  }),
  refresh: catchAsync(async (req, res) => {
    sendSession(req, res, await AuthServices.refreshSession(readRefresh(req)), 'Session refreshed.');
  }),
  logout: catchAsync(async (req, res) => {
    await AuthServices.logout(readRefresh(req));
    res.clearCookie(REFRESH_COOKIE, cookieOptions());
    ok(res, 'Logged out.');
  }),
  me: catchAsync(async (req, res) => {
    ok(res, 'Current user.', await AuthServices.me(req.user.id));
  }),
  checkHandle: catchAsync(async (req, res) => {
    const handle = typeof req.query.handle === 'string' ? req.query.handle : '';
    ok(res, 'Handle checked.', await AuthServices.checkHandle(handle, req.user?.id));
  }),
  setHandle: catchAsync(async (req, res) => {
    ok(res, 'Handle saved.', await AuthServices.setHandle(req.user.id, req.body.handle));
  }),
  setRole: catchAsync(async (req, res) => {
    ok(res, 'Role saved.', await AuthServices.setRole(req.user.id, req.body.role));
  }),
  setBirthday: catchAsync(async (req, res) => {
    ok(res, 'Date of birth saved.', await AuthServices.setBirthday(req.user.id, req.body.birthday));
  }),
  acceptTerms: catchAsync(async (req, res) => {
    ok(res, 'Terms accepted.', await AuthServices.acceptTerms(req.user.id, req.body.termsVersion));
  }),
};
