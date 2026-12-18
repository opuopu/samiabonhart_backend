import { RequestHandler, Router } from 'express';
import { apiPublicUrl } from '../../lib/apiPublicUrl';

/** The app's own link scheme (app.json) and its payout screen. */
export const APP_PAYOUT_LINK = 'samiabonhartapp://creator/payout';

/** Stripe only accepts web addresses, so an app link (or nothing) falls back to our own page. */
export function connectPageUrl(configured: string | undefined, page: 'return' | 'refresh'): string {
  if (configured && /^https?:\/\//i.test(configured)) return configured;
  return `${apiPublicUrl()}/api/v1/payments/connect/${page}`;
}

/** Page Stripe opens after payout setup. It holds no account data; the app asks for the status itself. */
const page = (title: string, text: string): RequestHandler => (_req, res) => {
  res.set('Cache-Control', 'no-store').type('html').send(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="refresh" content="0;url=${APP_PAYOUT_LINK}"><title>${title}</title></head>
<body style="font-family:sans-serif;max-width:420px;margin:64px auto;padding:0 24px;text-align:center">
<h1 style="font-size:22px">${title}</h1><p>${text}</p>
<p><a href="${APP_PAYOUT_LINK}" style="display:inline-block;padding:12px 24px;border-radius:24px;background:#111;color:#fff;text-decoration:none">Back to Makora</a></p>
</body></html>`);
};

const router = Router();
router.get('/connect/return', page('You can go back to the app', 'Makora will check your payout details with Stripe.'));
router.get('/connect/refresh', page('This link has expired', 'Go back to the app and open payout setup again.'));

export const PaymentReturnRoutes = router;
