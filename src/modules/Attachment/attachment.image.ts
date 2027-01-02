import { Buffer } from 'buffer';
import { loadSharp, UnreadableImageError } from '../../lib/previewImage';

/**
 * Longest side of a photo in a chat, ticket or report. Finished work is only delivered through Deliver files,
 * so the full size never goes through a chat.
 */
export const ATTACHMENT_SIDE = 1600;
const MAX_INPUT_PIXELS = 65_000_000;
const RENDER_SECONDS = 20;

/** One photo at a time in this process, so a few large ones at once cannot use up the memory. */
let line: Promise<unknown> = Promise.resolve();

/** A new JPEG, upright and without EXIF or location. */
export function makeAttachmentImage(input: Buffer): Promise<{ bytes: Buffer; width: number; height: number }> {
  const next = line.then(() => render(input));
  line = next.catch(() => undefined);
  return next;
}

async function render(input: Buffer) {
  const sharp = await loadSharp();
  try {
    const { data, info } = await sharp(input, { limitInputPixels: MAX_INPUT_PIXELS, failOn: 'error' })
      .rotate() // upright, from the EXIF value
      .resize({ width: ATTACHMENT_SIDE, height: ATTACHMENT_SIDE, fit: 'inside', withoutEnlargement: true })
      .flatten({ background: '#ffffff' })
      .toColourspace('srgb')
      .jpeg({ quality: 82 }) // metadata is left out unless asked for
      .timeout({ seconds: RENDER_SECONDS })
      .toBuffer({ resolveWithObject: true });
    return { bytes: data, width: info.width, height: info.height };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (/timeout/i.test(message)) throw err; // a busy server, so worth another try
    throw new UnreadableImageError(message);
  }
}
