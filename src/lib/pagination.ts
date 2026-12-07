export type Page = { page: number; limit: number; skip: number };

export function parsePage(query: Record<string, unknown>, maxLimit = 100): Page {
  const page = Math.max(1, Number(query.page) || 1);
  const limit = Math.min(maxLimit, Math.max(1, Number(query.limit) || 20));
  return { page, limit, skip: (page - 1) * limit };
}

export function pageMeta(p: Page, total: number) {
  return { page: p.page, limit: p.limit, total, totalPage: Math.max(1, Math.ceil(total / p.limit)) };
}

export function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}
