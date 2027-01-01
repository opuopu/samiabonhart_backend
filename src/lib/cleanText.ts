import { z } from 'zod';

/** Without control characters and broken unicode. Line breaks stay only when asked for. */
export const cleanText = (v: string, lines = false): string =>
  v.replace(/\r\n?/g, '\n').replace(lines ? /[^\P{C}\n\t\u200d]/gu : /\p{C}|\p{Zl}|\p{Zp}/gu, lines ? '' : ' ').trim();

/** One line of text from a request. */
export const lineInput = (max: number, min = 1) => z.string().max(max * 2).transform((v) => cleanText(v).replace(/\s+/g, ' ')).pipe(z.string().min(min).max(max));
