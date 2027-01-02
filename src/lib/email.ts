import { Resend } from 'resend';
import { logger } from './logger';

export type TEmail = {
  to: string;
  subject: string;
  text: string;
  html?: string;
  /** Name shown as the sender. The address stays ours. */
  fromName?: string;
  replyTo?: string;
  attachments?: { filename: string; content: Buffer }[];
};

/** On our verified domain, so it always works with our key. */
export const DEFAULT_SENDER = 'Makora <no-reply@getmakora.app>';

/** A value from an env file, without the quote marks some loaders keep. */
const clean = (v: string | undefined) => (v ?? '').trim().replace(/^(["'])(.*)\1$/, '$2').trim();

/** "Name <address>" with another name. Characters that could break the header are dropped. */
function withName(sender: string, name: string | undefined): string {
  const safe = (name ?? '').replace(/[\p{Cc}"<>\\]/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 150);
  if (!safe) return sender;
  return `"${safe}" <${/<([^<>]+)>/.exec(sender)?.[1] ?? sender}>`;
}

let client: Resend | null = null;

/**
 * Send one email through Resend. Without RESEND_API_KEY (local dev) the email
 * is written to the log instead, so codes can be read from the console.
 * Answers false when production has no key, so nothing was sent. Throws when the provider refuses it.
 */
export async function sendEmail(mail: TEmail): Promise<boolean> {
  const key = clean(process.env.RESEND_API_KEY);
  if (!key) {
    if (process.env.NODE_ENV === 'production') {
      logger.error({ to: mail.to, subject: mail.subject }, 'RESEND_API_KEY missing: email not sent');
      return false;
    }
    logger.info({ to: mail.to, subject: mail.subject, text: mail.text }, 'Email (dev, not sent)');
    return true;
  }
  client ??= new Resend(key);
  const resend = client;
  const send = (from: string) => resend.emails.send({
    from: withName(from, mail.fromName),
    to: mail.to,
    subject: mail.subject,
    text: mail.text,
    html: mail.html,
    ...(mail.replyTo ? { replyTo: mail.replyTo } : {}),
    ...(mail.attachments?.length ? { attachments: mail.attachments } : {}),
  });

  const sender = clean(process.env.EMAIL_FROM) || DEFAULT_SENDER;
  let { error } = await send(sender);
  // 403 and 422 mean Resend refused the request (bad sender or unverified domain), so nothing was sent yet.
  if (error && sender !== DEFAULT_SENDER && (error.statusCode === 403 || error.statusCode === 422)) {
    logger.warn({ sender, err: error.message }, 'EMAIL_FROM refused, using the default sender');
    ({ error } = await send(DEFAULT_SENDER));
  }
  if (error) {
    logger.error({ to: mail.to, code: error.name, err: error.message }, 'Email send failed');
    throw new Error('Email send failed');
  }
  return true;
}
