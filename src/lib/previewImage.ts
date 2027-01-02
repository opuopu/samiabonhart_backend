/** Longest side of a preview, in pixels. */
export const PREVIEW_SIDE = 1000;
/** Larger pictures get no preview: opening them could take too much memory. */
const MAX_INPUT_PIXELS = 65_000_000;
const RENDER_SECONDS = 30;

/** The file can never become a preview (broken, too large, a format we cannot open), so trying again is pointless. */
export class UnreadableImageError extends Error {}

// The word is drawn as lines, because the live image has no fonts. Each letter is 10 units high.
const LETTERS: [width: number, path: string][] = [
  [8, 'M0 10V0L4 6L8 0V10'],
  [8, 'M0 10L4 0L8 10M1.6 6.5H6.4'],
  [7, 'M0 0V10M7 0L0 6M2.6 3.8L7 10'],
  [9, 'M4.5 0A4.5 5 0 1 1 4.5 10A4.5 5 0 1 1 4.5 0Z'],
  [7, 'M0 10V0H4A3 3 0 0 1 4 6H0M4 6L7 10'],
  [8, 'M0 10L4 0L8 10M1.6 6.5H6.4'],
];
const LETTER_GAP = 3;
const STEP_X = 76;
const STEP_Y = 28;

/** "MAKORA" in slanted rows over the whole picture, so every usable crop still carries it. */
export function watermarkSvg(width: number, height: number): string {
  let x = 0;
  const word = LETTERS.map(([w, d]) => {
    const letter = `<path transform="translate(${x} 0)" d="${d}"/>`;
    x += w + LETTER_GAP;
    return letter;
  }).join('');
  const scale = Math.max(16, Math.max(width, height) * 0.042) / 10;
  const reach = Math.hypot(width, height) / 2 / scale;
  const places: string[] = [];
  for (let row = -Math.ceil(reach / STEP_Y); row <= Math.ceil(reach / STEP_Y); row++) {
    const shift = row % 2 ? STEP_X / 2 : 0;
    for (let col = -Math.ceil(reach / STEP_X) - 1; col <= Math.ceil(reach / STEP_X); col++) {
      places.push(`<use href="#w" x="${col * STEP_X + shift}" y="${row * STEP_Y}"/>`);
    }
  }
  const words = places.join('');
  // A dark edge under white lines stays visible on bright and on dark pictures.
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><defs><g id="w">${word}</g></defs>`
    + `<g transform="translate(${width / 2} ${height / 2}) rotate(-30) scale(${scale})" fill="none" stroke-linecap="round" stroke-linejoin="round">`
    + `<g stroke="#000" stroke-width="2.4" opacity="0.28">${words}</g><g stroke="#fff" stroke-width="1.3" opacity="0.55">${words}</g></g></svg>`;
}

/** By content, not by name: only these formats ever reach the image library. */
function isPhoto(b: Buffer): boolean {
  if (b.length < 12) return false;
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return true;
  if (b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return true;
  if (b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return true;
  return b.toString('latin1', 4, 8) === 'ftyp' && /^(hei|hev|mif1|msf1)/.test(b.toString('latin1', 8, 12));
}

/** Loaded on first use, so a missing image library can only stop previews, never the API. */
export async function loadSharp() {
  const { default: sharp } = await import('sharp');
  sharp.cache(false);
  sharp.concurrency(1);
  return sharp;
}

/** A small watermarked JPEG of a photo, upright and without EXIF or location. */
export async function makePreviewImage(input: Buffer): Promise<Buffer> {
  if (!isPhoto(input)) throw new UnreadableImageError('Not a photo we can open');
  const sharp = await loadSharp();
  try {
    const { data, info } = await sharp(input, { limitInputPixels: MAX_INPUT_PIXELS, failOn: 'error' })
      .rotate() // upright, from the EXIF value
      .resize({ width: PREVIEW_SIDE, height: PREVIEW_SIDE, fit: 'inside', withoutEnlargement: true })
      .flatten({ background: '#ffffff' })
      .toColourspace('srgb')
      .timeout({ seconds: RENDER_SECONDS })
      .raw()
      .toBuffer({ resolveWithObject: true });
    // Metadata is left out unless asked for, and these raw pixels carry none.
    return await sharp(data, { raw: { width: info.width, height: info.height, channels: info.channels } })
      .composite([{ input: Buffer.from(watermarkSvg(info.width, info.height)) }])
      .jpeg({ quality: 72 })
      .timeout({ seconds: RENDER_SECONDS })
      .toBuffer();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (/timeout/i.test(message)) throw err; // a busy server, so worth another try
    throw new UnreadableImageError(message);
  }
}
