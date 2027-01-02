import zlib from 'zlib';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { makeDb } from './booking/fakes';

// Asking for a copy of your data: one per 24 hours, made once, deleted after 7 days and with the account.
// What is inside is checked against a real database in tests/e2e/z-data-export.e2e.ts.

const h = vi.hoisted(() => ({ db: null as any, files: new Map<string, Buffer>(), on: true, failPut: false, failRemove: false, during: null as null | (() => Promise<unknown>) }));
vi.mock('../src/lib/prisma', () => ({ prisma: new Proxy({}, { get: (_t, k) => h.db[k] }) }));
vi.mock('../src/lib/tell', () => ({ tell: vi.fn() }));
vi.mock('../src/modules/DataExport/dataExport.collect', () => ({ collectUserData: vi.fn(async () => [{ name: 'profile.json', bytes: Buffer.from('{}') }]) }));
vi.mock('../src/modules/DataExport/dataExport.storage', () => {
  let n = 0;
  return {
    exportStorageOn: () => h.on,
    newExportKey: (id: string) => `exports/${id}/${++n}.zip`,
    putExport: async (key: string, bytes: Buffer) => {
      if (h.failPut) throw new Error('storage down');
      await h.during?.();
      h.files.set(key, bytes);
    },
    exportLink: async (key: string) => `https://signed.test/${key}`,
    removeExport: async (key: string) => {
      if (h.failRemove) throw new Error('storage down');
      h.files.delete(key);
    },
  };
});

import { tell } from '../src/lib/tell';
import { collectUserData } from '../src/modules/DataExport/dataExport.collect';
import { endDataExport, getDataExport, removeDataExport, requestDataExport, runDataExportCleanup, runDataExports } from '../src/modules/DataExport/dataExport.service';
import { crc32, zipStored } from '../src/modules/DataExport/zip';

const T0 = new Date('2027-01-02T10:00:00Z');
const at = (hours: number) => new Date(T0.getTime() + hours * 3_600_000);
const row = () => h.db.dataExport.rows[0];

beforeEach(() => {
  h.db = makeDb();
  h.files.clear();
  Object.assign(h, { on: true, failPut: false, failRemove: false, during: null });
  vi.mocked(tell).mockClear();
  vi.mocked(collectUserData).mockClear();
});

describe('asking', () => {
  it('NONE, then PREPARING, then READY with a link and the day it goes', async () => {
    expect(await getDataExport('u1', T0)).toEqual({ status: 'NONE', url: null, expiresAt: null });
    expect(await requestDataExport('u1', T0)).toEqual({ status: 'PREPARING' });
    expect(await getDataExport('u1', T0)).toEqual({ status: 'PREPARING', url: null, expiresAt: null });
    expect(await runDataExports(T0)).toBe(1);
    expect(await getDataExport('u1', T0)).toEqual({ status: 'READY', url: `https://signed.test/${row().storageKey}`, expiresAt: at(168) });
    expect(await getDataExport('u2', T0)).toMatchObject({ status: 'NONE', url: null });
    expect(vi.mocked(tell).mock.calls.map((c) => c.slice(0, 2))).toEqual([['u1', 'account.export_ready']]);
  });

  it('pressing twice makes one copy; one per 24 hours; then the old file is replaced', async () => {
    await Promise.all([requestDataExport('u1', T0), requestDataExport('u1', T0)]);
    await Promise.all([runDataExports(T0), runDataExports(T0)]);
    expect(collectUserData).toHaveBeenCalledTimes(1);
    expect(tell).toHaveBeenCalledTimes(1);
    await expect(requestDataExport('u1', at(23.9))).rejects.toMatchObject({ statusCode: 429, code: 'EXPORT_LIMIT' });
    const first = row().storageKey;
    await requestDataExport('u1', at(24));
    await runDataExports(at(24));
    expect([...h.files.keys()]).toEqual([row().storageKey]);
    expect(row().storageKey).not.toBe(first);
  });

  it('says so when there is no storage', async () => {
    h.on = false;
    await expect(requestDataExport('u1', T0)).rejects.toMatchObject({ statusCode: 503 });
    expect(h.db.dataExport.rows).toEqual([]);
  });

  it('three failures give FAILED without a notice, and it can be asked for again at once', async () => {
    await requestDataExport('u1', T0);
    h.failPut = true;
    for (const t of [0, 1, 2]) await runDataExports(at(t));
    expect(await getDataExport('u1', at(2))).toMatchObject({ status: 'FAILED', url: null });
    expect(tell).not.toHaveBeenCalled();
    h.failPut = false;
    await requestDataExport('u1', at(2));
    expect(await runDataExports(at(2))).toBe(1);
  });
});

describe('deleting', () => {
  const ready = async () => {
    await requestDataExport('u1', T0);
    await runDataExports(T0);
  };

  it('after 7 days the file and the row go, not before; a storage failure is tried again', async () => {
    await ready();
    expect(await runDataExportCleanup(at(167))).toBe(0);
    expect(h.files.size).toBe(1);
    expect((await getDataExport('u1', at(168))).status).toBe('NONE');
    h.failRemove = true;
    expect(await runDataExportCleanup(at(168))).toBe(0);
    expect(h.db.dataExport.rows).toHaveLength(1);
    h.failRemove = false;
    expect(await runDataExportCleanup(at(169))).toBe(1);
    expect([h.files.size, h.db.dataExport.rows.length]).toEqual([0, 0]);
  });

  it('with the account: the link stops, the file goes, and a failure is finished by the job', async () => {
    await ready();
    h.failRemove = true;
    await endDataExport(h.db, 'u1', at(1));
    await removeDataExport('u1', at(1));
    expect((await getDataExport('u1', at(1))).status).toBe('NONE');
    h.failRemove = false;
    await runDataExportCleanup(at(2));
    expect([h.files.size, h.db.dataExport.rows.length]).toEqual([0, 0]);
  });

  it('an account deleted while the copy is uploaded leaves no file and gets no notice', async () => {
    await requestDataExport('u1', T0);
    h.during = async () => {
      await endDataExport(h.db, 'u1', T0);
      await removeDataExport('u1', T0);
    };
    expect(await runDataExports(T0)).toBe(0);
    expect(h.files.size).toBe(0);
    expect(tell).not.toHaveBeenCalled();
    await runDataExportCleanup(at(1));
    expect(h.db.dataExport.rows).toEqual([]);
  });
});

describe('the zip file', () => {
  it('has the checksums, sizes and places a reader needs', () => {
    const files = [{ name: 'a.json', bytes: Buffer.from('{"name":"Zoë"}') }, { name: 'bücher.txt', bytes: Buffer.alloc(0) }];
    const zip = zipStored(files, T0);
    const end = zip.length - 22;
    expect(zip.readUInt32LE(end)).toBe(0x06054b50);
    expect(zip.readUInt16LE(end + 10)).toBe(2);
    let p = zip.readUInt32LE(end + 16);
    for (const f of files) {
      expect(zip.readUInt32LE(p)).toBe(0x02014b50);
      const nameLength = zip.readUInt16LE(p + 28);
      const size = zip.readUInt32LE(p + 24);
      const local = zip.readUInt32LE(p + 42);
      expect(zip.subarray(p + 46, p + 46 + nameLength).toString()).toBe(f.name);
      expect(zip.readUInt32LE(local)).toBe(0x04034b50);
      expect(zip.subarray(local + 30 + nameLength, local + 30 + nameLength + size)).toEqual(f.bytes);
      expect(zip.readUInt32LE(p + 16)).toBe(zlib.crc32(f.bytes));
      p += 46 + nameLength;
    }
    expect(p).toBe(end);
    expect(crc32(Buffer.from('123456789'))).toBe(0xcbf43926);
  });
});
