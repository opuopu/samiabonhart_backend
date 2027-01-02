import { Buffer } from 'buffer';
import { inflateSync } from 'zlib';

// Looks for the parts of a PDF that can do something when it is opened. Every object of a PDF is either plain in the file
// or packed in an object stream, so both are searched. What cannot be read is refused, never let through.

export type TPdfProblem = 'LOCKED' | 'ACTIVE' | 'UNREADABLE';

/** All object streams of one file together. Far above real documents; stops small files that unpack to gigabytes. */
const UNPACKED_MAX = 40 * 1024 * 1024;
const OBJECT_STREAMS_MAX = 5_000;

/** Names may be written with codes: /J#61vaScript is /JavaScript. */
const plain = (s: string) => s.replace(/#([0-9a-f]{2})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));

// After a name come a value or a closing sign. In front stands a space, a sign, or the key it belongs to. So a link to
// ".../Web/JavaScript" in a document is not taken for a script.
const ENCRYPT = /\/Encrypt[\s\0]*(?:<<|%|\d)/;
const ACTIVE = /(?:[\s\0<>[\]]|\/S|\/Type|\/Subtype)\/(?:JavaScript|Launch|EmbeddedFiles?|RichMedia|XFA)(?![A-Za-z0-9_.-])/;
const FILE_INSIDE = /\/EF[\s\0]*(?:<<|%|\d+[\s\0]+\d+[\s\0]+R)/;
const ONLY_FLATE = /\/Filter[\s\0]*\[?[\s\0]*\/FlateDecode(?![A-Za-z0-9])/;

const isActive = (text: string) => ACTIVE.test(text) || FILE_INSIDE.test(text);

/** Null when the file is fine to pass on. */
export function pdfProblem(bytes: Buffer): TPdfProblem | null {
  const raw = bytes.toString('latin1');
  if (!raw.startsWith('%PDF-')) return 'UNREADABLE';
  const whole = plain(raw);
  if (ENCRYPT.test(whole)) return 'LOCKED';
  if (isActive(whole)) return 'ACTIVE';

  let from = 0;
  let unpacked = 0;
  let count = 0;
  for (const m of raw.matchAll(/(?<!end)stream[ \t]*(?:\r\n|\n|\r)/g)) {
    const start = m.index + m[0].length;
    const before = plain(raw.slice(from, m.index));
    from = start;
    const own = before.slice(Math.max(0, before.lastIndexOf('obj')));
    const packed = before.includes('ObjStm') || (/\/First(?![A-Za-z])/.test(own) && /\/N(?![A-Za-z])/.test(own));
    if (!packed || !before.includes('/Filter')) continue; // without a filter it was read above
    const filters = before.match(/\/[A-Za-z0-9]*Decode(?![A-Za-z])/g) ?? [];
    if (++count > OBJECT_STREAMS_MAX || filters.length !== 1 || !ONLY_FLATE.test(before) || before.includes('/Predictor')) return 'UNREADABLE';
    try {
      const objects = inflateSync(bytes.subarray(start), { maxOutputLength: UNPACKED_MAX - unpacked });
      unpacked += objects.length;
      if (isActive(` ${plain(objects.toString('latin1'))}`)) return 'ACTIVE';
    } catch {
      return 'UNREADABLE';
    }
    if (unpacked >= UNPACKED_MAX) return 'UNREADABLE';
  }
  return null;
}
