import { readFileSync } from 'fs';
import path from 'path';
import { logger } from '../../lib/logger';

// The Makora Studio part of the legal pages (prisma/legalStudio.json). It is added when a page is served and never
// saved in the page itself, so the STUDIO_ENABLED switch is all it takes.

type TText = { heading: string; text: string };
/** rule: replaces the text of that section. additions: go to the end of that section. section: new, at the end of the page. */
type TStudioLegal = { rule?: TText; additions?: TText[]; section: TText };

let cache: Record<string, TStudioLegal> | null = null;
const all = () =>
  (cache ??= JSON.parse(readFileSync(path.join(process.cwd(), 'prisma', 'legalStudio.json'), 'utf8')) as Record<string, TStudioLegal>);

export const hasStudioText = (slug: string): boolean => Object.keys(all()).includes(slug);

/** Change the text under "## Heading" or "## 9. Heading". Null when the page has no such section. */
function editSection(body: string, heading: string, edit: (text: string) => string): string | null {
  const head = new RegExp(`^## (?:\\d+\\.\\s+)?${heading}[ \\t]*$`, 'm').exec(body);
  if (!head) return null;
  const from = head.index + head[0].length;
  const next = body.slice(from).search(/^## /m);
  const to = next < 0 ? body.length : from + next;
  const rest = body.slice(to);
  return `${body.slice(0, from)}\n\n${edit(body.slice(from, to).trim())}${rest ? `\n\n${rest}` : ''}`;
}

/** A new last section, with the next number when the page numbers its sections. */
function addSection(body: string, { heading, text }: TText): string {
  const numbers = [...body.matchAll(/^## (\d+)\./gm)].map((m) => Number(m[1]));
  return `${body.trimEnd()}\n\n## ${numbers.length ? `${Math.max(...numbers) + 1}. ` : ''}${heading}\n\n${text}`;
}

/** The page as it reads while Studio is on. Text that an admin already put into the page is not added twice. */
export function withStudioText(slug: string, stored: string): string {
  if (!hasStudioText(slug)) return stored;
  const { rule, additions = [], section } = all()[slug];
  let body = stored;
  if (rule && !body.includes(rule.text)) {
    const edited = editSection(body, rule.heading, () => rule.text);
    if (!edited) logger.warn({ slug, heading: rule.heading }, 'legal page section not found, Studio rule added at the end');
    body = edited ?? addSection(body, { heading: 'Makora clients and your own clients', text: rule.text });
  }
  for (const a of additions) {
    if (body.includes(a.text)) continue;
    const edited = editSection(body, a.heading, (text) => `${text}\n\n${a.text}`);
    if (!edited) logger.warn({ slug, heading: a.heading }, 'legal page section not found, Studio items not added to it');
    body = edited ?? body;
  }
  return editSection(body, section.heading, (text) => text) ? body : addSection(body, section);
}
