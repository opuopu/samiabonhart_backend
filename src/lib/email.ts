import { Resend } from 'resend';
import { logger } from './logger';

export type TEmail = { to: string; subject: string; text: string; html?: string };

let client: Resend | null = null;

/**
 * Send one email through Resend. Without RESEND_API_KEY (local dev) the email
 * is written to the log instead, so codes can be read from the console.
 */
export async function sendEmail(mail: TEmail): Promise<void> {
  const key = process.env.RESEND_API_KEY;
  if (!key) {
    if (process.env.NODE_ENV === 'production') {
      logger.error({ to: mail.to, subject: mail.subject }, 'RESEND_API_KEY missing: email not sent');
      return;
    }
    logger.info({ to: mail.to, subject: mail.subject, text: mail.text }, 'Email (dev, not sent)');
    return;
  }
  client ??= new Resend(key);
  const { error } = await client.emails.send({
    from: process.env.EMAIL_FROM || 'Makora <no-reply@getmakora.app>',
    to: mail.to,
    subject: mail.subject,
    text: mail.text,
    html: mail.html,
  });
  if (error) {
    logger.error({ to: mail.to, err: error.message }, 'Email send failed');
    throw new Error('Email send failed');
  }
}
