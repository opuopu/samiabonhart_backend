import { beforeEach, describe, expect, it, vi } from 'vitest';
import { makeDb, table } from './booking/fakes';

const h = vi.hoisted(() => ({ db: null as any }));
vi.mock('../src/lib/prisma', () => ({ prisma: new Proxy({}, { get: (_t, k) => h.db[k] }) }));

import { needsGear } from '../src/modules/CreatorProfile/creatorProfile.constant';
import { CreatorProfileValidation } from '../src/modules/CreatorProfile/creatorProfile.validation';
import { CreatorProfileService } from '../src/modules/CreatorProfile/creatorProfile.service';
import { CreatorSetupService } from '../src/modules/CreatorSetup/creatorSetup.service';

const update = (body: unknown) => CreatorProfileValidation.update.safeParse({ body });
const create = (body: unknown) => CreatorProfileValidation.create.safeParse({ body });

describe('gear validation', () => {
  it('accepts camera and model, with or without extras; trims and removes duplicates', () => {
    expect(update({ gearCamera: 'IPHONE', gearModel: 'iPhone 16 Pro' }).success).toBe(true);
    const r = update({ gearCamera: 'MIRRORLESS', gearModel: '  Sony A7 IV ', gear: ['GIMBAL', 'LIGHTS', 'GIMBAL'] });
    expect(r.success && r.data.body).toEqual({ gearCamera: 'MIRRORLESS', gearModel: 'Sony A7 IV', gear: ['GIMBAL', 'LIGHTS'] });
  });

  it('needs camera and model whenever the gear step is sent', () => {
    expect(update({ gear: ['TRIPOD'] }).success).toBe(false);
    expect(update({ gearCamera: 'DSLR' }).success).toBe(false);
    expect(update({ gearModel: 'Canon R5' }).success).toBe(false);
    expect(create({ displayName: 'Ana', gear: [] }).success).toBe(false);
    expect(create({ displayName: 'Ana' }).success).toBe(true);
    expect(update({ bio: 'Hi' }).success).toBe(true);
  });

  it('refuses unknown cameras, free-text extras, and an empty or long model', () => {
    const base = { gearCamera: 'CINEMA', gearModel: 'FX3' };
    expect(update({ ...base, gearCamera: 'WEBCAM' }).success).toBe(false);
    expect(update({ ...base, gear: ['Ring light'] }).success).toBe(false);
    expect(update({ ...base, gearModel: '   ' }).success).toBe(false);
    expect(update({ ...base, gearModel: 'x'.repeat(81) }).success).toBe(false);
  });
});

describe('needsGear', () => {
  const USER = 'creator-user-1';
  const seed = (status: string, gearCamera: string | null) =>
    h.db.creatorProfile.create({ data: { id: 'creator-1', userId: USER, displayName: 'Ana', skills: [], gear: ['Old free text'], status, gearCamera } });

  beforeEach(() => {
    const db: any = makeDb();
    db.portfolioItem = table('portfolioItem');
    db.creatorGenre = { count: async () => 0 };
    h.db = db;
  });

  it('is true only for an approved creator without a main camera', () => {
    expect(needsGear({ status: 'APPROVED', gearCamera: null })).toBe(true);
    expect(needsGear({ status: 'APPROVED', gearCamera: 'IPHONE' })).toBe(false);
    for (const status of ['DRAFT', 'PENDING', 'REJECTED', 'SUSPENDED', 'LEFT']) expect(needsGear({ status, gearCamera: null })).toBe(false);
    expect(needsGear(null)).toBe(false);
  });

  it('is in the own profile (old free-text gear still returned) and the setup checklist', async () => {
    await seed('APPROVED', null);
    expect(await CreatorProfileService.getOwnView(USER)).toMatchObject({ needsGear: true, gear: ['Old free text'] });
    expect((await CreatorSetupService.getChecklist(USER)).needsGear).toBe(true);
  });

  it('turns off once the camera is saved', async () => {
    await seed('APPROVED', 'ANDROID');
    expect((await CreatorProfileService.getOwnView(USER)).needsGear).toBe(false);
    expect((await CreatorSetupService.getChecklist(USER)).needsGear).toBe(false);
  });
});
