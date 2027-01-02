import { checkContact, ContactReason } from '../../lib/contactBlocker';

export type TAttachmentKind = 'image' | 'pdf';

const ENDING = /\.(?:jpe?g|png|webp|hei[cf]|pdf)$/i;
const NAME_MAX = 100;

function baseOf(raw: string): string {
  return raw
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, '')
    .replace(/\p{Surrogate}/gu, '') // half an emoji
    .replace(/[\\/]/g, '-')
    .trim()
    .replace(ENDING, '')
    .trim();
}

/** A tidy name that always ends in the real type, so "offer.exe" sent as a PDF is shown as "offer.exe.pdf". */
export function fileName(raw: string, kind: TAttachmentKind): string {
  const base = Array.from(baseOf(raw)).slice(0, NAME_MAX).join('').trim();
  return kind === 'image' ? `${base || 'Photo'}.jpg` : `${base || 'Document'}.pdf`;
}

// Names a phone gives by itself, like IMG_20270102_123456, 1000012345 or "Screenshot_20270102-123456_Instagram".
const SCREENSHOT = /^screen[ _-]?(?:shot|recording)(?![a-z])/i;
const NUMBERED = /^(?:fb_img|img|pxl|dscn?|dcim|vid|mvimg|photo|image|picture|picsart|scan|doc|document|file|signal|received|snapchat|whatsapp (?:image|document))?[\d\s_.()-]*(?:(?:wa|at|am|pm|mp|hdr|burst|portrait|cover|edited|copy)[\d\s_.()-]*)*$/i;
const RANDOM_ID = /^[0-9a-f]{8}-?(?:[0-9a-f]{4}-?){3}[0-9a-f]{12}$/i;
const fromDevice = (base: string) => SCREENSHOT.test(base) || NUMBERED.test(base) || RANDOM_ID.test(base);

const DATE = /(?<!\d)(?:19|20)\d{2}[-_. ]?(?:0[1-9]|1[0-2])[-_. ]?(?:0[1-9]|[12]\d|3[01])(?!\d)/g;

/**
 * The contact blocker for a file name in a chat. A name the phone made is not the person's doing: it is replaced by a
 * plain one, without a strike. Any other name with contact details stops the message, as text does.
 */
export function checkFileName(raw: string): { name: string; reasons: ContactReason[] } {
  const base = baseOf(raw);
  const text = base.replace(DATE, ' x ');
  const reasons = [...new Set([...checkContact(text).reasons, ...checkContact(text.replace(/[_-]+/g, ' ')).reasons])];
  if (!reasons.length) return { name: raw, reasons };
  return fromDevice(base) ? { name: '', reasons: [] } : { name: raw, reasons };
}
