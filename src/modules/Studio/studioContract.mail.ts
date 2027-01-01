import config from '../../config';
import { sendEmail } from '../../lib/email';
import { logger } from '../../lib/logger';
import { partiesOf, TContract, timeZoneOf } from './studioContract.shared';

export const signUrlOf = (token: string) => `${config.site_url}/sign/${token}`;

/** Mail the client the link to sign. False when it could not be sent; the contract stays sent and can be sent again. */
export async function mailSignLink(c: TContract): Promise<boolean> {
  const { from, clientName, clientEmail } = partiesOf(c);
  if (!clientEmail || !c.publicToken || !c.expiresAt) return false;
  const until = c.expiresAt.toLocaleDateString('en-US', { timeZone: timeZoneOf(c), year: 'numeric', month: 'long', day: 'numeric' });
  try {
    return await sendEmail({
      to: clientEmail,
      fromName: `${from} via Makora`,
      replyTo: c.creator.user.email,
      subject: `${from} sent you a contract to sign`,
      text: `Hi ${clientName},\n\n${from} sent you a contract: ${c.title}.\n\nRead and sign it here:\n${signUrlOf(c.publicToken)}\n\nYou can sign it until ${until}. This link is only for you, so please do not share it.\n\nSent with Makora`,
    });
  } catch (err) {
    logger.warn({ err, contractId: c.id }, 'contract email failed');
    return false;
  }
}

/** Mail one side the signed copy. False when it could not be sent. */
export async function mailSignedCopy(c: TContract, side: 'client' | 'creator', pdf: Buffer): Promise<boolean> {
  const { from, clientName, clientEmail } = partiesOf(c);
  const to = side === 'client' ? clientEmail : c.creator.user.email;
  if (!to) return false;
  try {
    return await sendEmail({
      to,
      subject: `Signed contract: ${c.title}`,
      text: side === 'client'
        ? `Hi ${clientName},\n\nYou signed the contract "${c.title}" with ${from}. Your signed copy is attached.\n\nSent with Makora`
        : `Hi ${from},\n\n${clientName} signed the contract "${c.title}". The signed copy is attached.\n\nMakora`,
      ...(side === 'client' ? { fromName: `${from} via Makora`, replyTo: c.creator.user.email } : {}),
      attachments: [{ filename: 'signed-contract.pdf', content: pdf }],
    });
  } catch (err) {
    logger.warn({ err, contractId: c.id, side }, 'signed contract email failed');
    return false;
  }
}
