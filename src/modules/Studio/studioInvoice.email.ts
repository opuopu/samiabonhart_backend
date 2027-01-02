import { sendEmail } from '../../lib/email';
import { usd } from './studioInvoice.money';

const escapeHtml = (v: string) => v.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const longDay = (d: Date) => new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', month: 'long', day: 'numeric', year: 'numeric' }).format(d);

export type TInvoiceMail = {
  kind: 'INVOICE' | 'REMINDER';
  to: string;
  replyTo: string;
  business: string;
  clientName: string;
  number: string;
  /** The balance due, and the deposit when it is asked for first. */
  dueCents: number;
  depositCents: number;
  dueDate: Date | null;
  overdue: boolean;
  payUrl: string;
  pdf?: Buffer | null;
};

const pdfFile = (number: string, pdf: Buffer) => ({ filename: `Invoice-${number.replace(/[^\w-]/g, '_')}.pdf`, content: pdf });

/** The creator's own copy of an invoice that went out. The client's pay link is not in it. */
export async function sendInvoiceCopy(m: { to: string; clientName: string; number: string; totalCents: number; dueDate: Date | null; pdf: Buffer | null }): Promise<boolean> {
  const due = m.dueDate ? ` It is due on ${longDay(m.dueDate)}.` : '';
  return sendEmail({
    to: m.to,
    subject: `Copy of invoice ${m.number} to ${m.clientName}`.replace(/\s+/g, ' '),
    text: [
      `You sent invoice ${m.number} for ${usd(m.totalCents)} to ${m.clientName}.${due}`,
      m.pdf ? 'The invoice is attached for your records.' : 'You can download it in Makora Studio.',
      'Makora',
    ].join('\n\n'),
    ...(m.pdf ? { attachments: [pdfFile(m.number, m.pdf)] } : {}),
  });
}

/** Invoice or reminder to the client. Names come from people, so they are escaped in the HTML part. */
export async function sendInvoiceMail(m: TInvoiceMail): Promise<void> {
  const reminder = m.kind === 'REMINDER';
  const due = m.dueDate ? (m.overdue ? ` It was due on ${longDay(m.dueDate)}.` : ` It is due on ${longDay(m.dueDate)}.`) : '';
  const lines = [
    `Hi ${m.clientName},`,
    reminder
      ? `This is a reminder from ${m.business}. Balance due on invoice ${m.number}: ${usd(m.dueCents)}.${due}`
      : `${m.business} sent you invoice ${m.number} for ${usd(m.dueCents)}.${due}`,
    ...(m.depositCents > 0 ? [`You can start with the deposit of ${usd(m.depositCents)}.`] : []),
  ];
  const end = `Questions? Reply to this email to reach ${m.business}.`;
  const subject = `${reminder ? 'Reminder: invoice' : 'Invoice'} ${m.number} from ${m.business}`.replace(/\s+/g, ' ');
  const html = `<div style="font-family:sans-serif;max-width:520px;margin:0 auto;padding:24px;color:#111;font-size:16px;line-height:1.5">
${lines.map((l) => `<p>${escapeHtml(l)}</p>`).join('\n')}
<p><a href="${escapeHtml(m.payUrl)}" style="display:inline-block;padding:12px 24px;border-radius:24px;background:#111;color:#fff;text-decoration:none">View and pay</a></p>
<p>${escapeHtml(end)}</p>
</div>`;
  const sent = await sendEmail({
    to: m.to,
    subject,
    text: [...lines, `View and pay: ${m.payUrl}`, end].join('\n\n'),
    html,
    fromName: `${m.business} via Makora`,
    replyTo: m.replyTo,
    ...(m.pdf ? { attachments: [pdfFile(m.number, m.pdf)] } : {}),
  });
  if (!sent) throw new Error('Email is not set up');
}
