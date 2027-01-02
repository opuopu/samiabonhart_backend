import { randomBytes } from 'crypto';
import { Readable } from 'stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { pingScanner, scanStream } from '../src/lib/clamd';
import { assertStudioRule } from '../src/modules/Admin/admin.studioRules';
import { fakeClamd } from './helpers/fakeClamd';

const QUICK = { connectMs: 300, idleMs: 300, totalMs: 2000 };
const file = randomBytes(300_000);
const stream = (b: Buffer = file) => Readable.from([b.subarray(0, 100_001), b.subarray(100_001)]);
let clamd: Awaited<ReturnType<typeof fakeClamd>>;

beforeEach(async () => {
  clamd = await fakeClamd();
  Object.assign(process.env, { CLAMAV_HOST: '127.0.0.1', CLAMAV_PORT: String(clamd.port) });
});
afterEach(async () => {
  await clamd.stop();
  delete process.env.CLAMAV_HOST;
  delete process.env.CLAMAV_PORT;
});

describe('clamd', () => {
  it('sends the whole file and reads clean and infected', async () => {
    await pingScanner(QUICK);
    expect(await scanStream(stream(), file.length, QUICK)).toEqual({ result: 'CLEAN' });
    expect(clamd.state.files[0].equals(file)).toBe(true);
    clamd.state.mode = 'infected';
    expect(await scanStream(stream(), file.length, QUICK)).toEqual({ result: 'INFECTED', virus: 'Eicar-Signature' });
  });

  it('over the limit is never clean and never a virus', async () => {
    clamd.state.mode = 'skipped';
    expect(await scanStream(stream(), file.length, QUICK)).toEqual({ result: 'TOO_LARGE' });
    Object.assign(clamd.state, { mode: 'clean', limit: 250_000 });
    expect(await scanStream(stream(), file.length, QUICK)).toEqual({ result: 'TOO_LARGE' });
  });

  it('no answer, a closed connection, a server that is down and a cut file all throw', async () => {
    clamd.state.mode = 'silent';
    await expect(scanStream(stream(), file.length, QUICK)).rejects.toThrow('did not answer in time');
    clamd.state.mode = 'hangup';
    await expect(scanStream(stream(), file.length, QUICK)).rejects.toThrow('without an answer');
    clamd.state.mode = 'clean';
    await expect(scanStream(stream(), file.length + 1, QUICK)).rejects.toThrow('Storage gave 300000 of 300001');
    const broken = new Readable({ read() { this.destroy(new Error('storage broke')); } });
    await expect(scanStream(broken, file.length, QUICK)).rejects.toThrow('storage broke');
    await clamd.stop();
    await expect(scanStream(stream(), file.length, QUICK)).rejects.toThrow('ECONNREFUSED');
    await expect(pingScanner(QUICK)).rejects.toThrow('ECONNREFUSED');
  });
});

describe('switching Studio on', () => {
  it('production needs the scanner; switching off and local work do not', () => {
    const before = process.env.NODE_ENV;
    try {
      process.env.NODE_ENV = 'production';
      expect(() => assertStudioRule('STUDIO_ENABLED', true)).not.toThrow();
      delete process.env.CLAMAV_HOST;
      expect(() => assertStudioRule('STUDIO_ENABLED', true)).toThrow('CLAMAV_HOST');
      expect(() => assertStudioRule('STUDIO_ENABLED', false)).not.toThrow();
      process.env.NODE_ENV = 'development';
      expect(() => assertStudioRule('STUDIO_ENABLED', true)).not.toThrow();
    } finally {
      process.env.NODE_ENV = before;
    }
  });
});
