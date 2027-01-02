import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({ findMany: vi.fn(), creator: vi.fn(), isPlus: vi.fn(), deleteMany: vi.fn(), del: vi.fn() }));
vi.mock('../src/lib/prisma', () => ({
  prisma: {
    portfolioItem: { findMany: m.findMany, deleteMany: m.deleteMany, delete: m.del },
    creatorProfile: { findUnique: m.creator },
    block: { findFirst: vi.fn(async () => null) },
  },
}));
vi.mock('../src/lib/plus', () => ({ isPlus: m.isPlus }));
vi.mock('../src/lib/businessRules', () => ({ getBusinessRule: vi.fn(async () => 6) }));
vi.mock('../src/modules/Moderation/moderation.service', () => ({
  visibleOnly: vi.fn(async (rows: any[]) => rows),
  moderateUploads: vi.fn(),
}));

import { PortfolioService } from '../src/modules/Portfolio/portfolio.service';

const LIVE = { status: 'APPROVED', idStatus: 'VERIFIED', payoutReady: true, marketOpen: true };
const items = Array.from({ length: 9 }, (_, i) => ({ id: `i${i}`, mediaUrl: `u${i}`, sort: i }));

beforeEach(() => {
  vi.clearAllMocks();
  m.findMany.mockResolvedValue(items);
  m.creator.mockResolvedValue({ userId: 'creator-user', ...LIVE });
});

describe('public portfolio cap', () => {
  it('free creator: only the first 6 by order, nothing deleted', async () => {
    m.isPlus.mockResolvedValue(false);
    const out = await PortfolioService.listForCreator('viewer', 'cp1');
    expect(out.map((i) => i.id)).toEqual(['i0', 'i1', 'i2', 'i3', 'i4', 'i5']);
    expect(m.findMany.mock.calls[0][0].orderBy).toEqual([{ sort: 'asc' }, { createdAt: 'asc' }]);
    expect(m.deleteMany).not.toHaveBeenCalled();
    expect(m.del).not.toHaveBeenCalled();
  });

  it('Plus creator: everything', async () => {
    m.isPlus.mockResolvedValue(true);
    expect(await PortfolioService.listForCreator('viewer', 'cp1')).toHaveLength(9);
    expect(m.isPlus).toHaveBeenCalledWith('creator-user');
  });

  it('not live: empty for others, complete for the creator', async () => {
    m.isPlus.mockResolvedValue(true);
    m.creator.mockResolvedValue({ userId: 'creator-user', ...LIVE, marketOpen: false });
    expect(await PortfolioService.listForCreator('viewer', 'cp1')).toEqual([]);
    expect(await PortfolioService.listForCreator('creator-user', 'cp1')).toHaveLength(9);
  });
});
