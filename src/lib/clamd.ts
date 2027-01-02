import { Buffer } from 'buffer';
import { connect, Socket } from 'net';
import { Readable, Transform } from 'stream';
import { pipeline } from 'stream/promises';

// Talks to a ClamAV server (clamd) over TCP. Anything but a clear "clean" answer is never read as clean.

export type TScanAnswer = { result: 'CLEAN' } | { result: 'INFECTED'; virus: string } | { result: 'TOO_LARGE' };
export type TScanTimes = { connectMs: number; idleMs: number; totalMs: number };

/** idleMs also covers the silence while clamd reads a large file it has received. */
export const SCAN_TIMES: TScanTimes = { connectMs: 10_000, idleMs: 6 * 60_000, totalMs: 12 * 60_000 };
const PING_TIMES: TScanTimes = { connectMs: 5_000, idleMs: 5_000, totalMs: 10_000 };
const MAX_ANSWER = 4096;
const CHUNK = 64 * 1024;

export const isScannerConfigured = () => !!process.env.CLAMAV_HOST?.trim();

function address() {
  const host = process.env.CLAMAV_HOST?.trim();
  if (!host) throw new Error('CLAMAV_HOST is not set');
  const port = Number(process.env.CLAMAV_PORT || 3310);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error('CLAMAV_PORT is not a port number');
  return { host, port };
}

/** Opens a connection, lets `write` send, and gives the one answer, which ends with a zero byte. */
function talk(write: (socket: Socket) => Promise<void>, times: TScanTimes): Promise<{ answer: string }> {
  return new Promise((resolve, reject) => {
    const socket = connect(address());
    let text = '';
    let settled = false;
    const settle = (act: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(connecting);
      clearTimeout(total);
      socket.destroy();
      act();
    };
    const fail = (err: Error) => settle(() => reject(err));
    const connecting = setTimeout(() => fail(new Error('The virus scanner did not accept the connection in time')), times.connectMs);
    const total = setTimeout(() => fail(new Error('The virus scan took too long')), times.totalMs);
    socket.setTimeout(times.idleMs, () => fail(new Error('The virus scanner did not answer in time')));
    socket.on('data', (data) => {
      text += data.toString('latin1');
      const end = text.indexOf('\0');
      if (end >= 0) settle(() => resolve({ answer: text.slice(0, end).trim() }));
      else if (text.length > MAX_ANSWER) fail(new Error('The virus scanner sent an answer we do not know'));
    });
    socket.on('error', fail);
    socket.on('close', () => fail(new Error('The virus scanner closed the connection without an answer')));
    socket.on('connect', () => {
      clearTimeout(connecting);
      write(socket).catch(fail);
    });
  });
}

/** The INSTREAM form: each piece with its length in front, then a zero length. A file that is not complete is never closed off. */
function frames(expectedBytes: number, onBytes: (n: number) => void) {
  let sent = 0;
  return new Transform({
    transform(chunk: Buffer, _enc, done) {
      for (let at = 0; at < chunk.length; at += CHUNK) {
        const piece = chunk.subarray(at, at + CHUNK);
        const size = Buffer.alloc(4);
        size.writeUInt32BE(piece.length);
        this.push(size);
        this.push(piece);
      }
      sent += chunk.length;
      onBytes(sent);
      done();
    },
    flush(done) {
      if (sent !== expectedBytes) return done(new Error(`Storage gave ${sent} of ${expectedBytes} bytes to scan`));
      this.push(Buffer.alloc(4));
      done();
    },
  });
}

/** Scans a file while it is read. Throws when the scanner is down, slow or unclear: then nothing is known about the file. */
export async function scanStream(source: Readable, expectedBytes: number, times: TScanTimes = SCAN_TIMES): Promise<TScanAnswer> {
  let sent = 0;
  // A late read error after the answer must not stop the server.
  source.on('error', () => undefined);
  try {
    const { answer } = await talk(async (socket) => {
      socket.write('zINSTREAM\0');
      await pipeline(source, frames(expectedBytes, (n) => { sent = n; }), socket, { end: false });
    }, times);
    // clamd names a skipped file this way when AlertExceedsMax is on. It is not a virus.
    if (/size limit exceeded/i.test(answer) || /Heuristics\.Limits\.Exceeded/i.test(answer)) return { result: 'TOO_LARGE' };
    const virus = /^stream: (.+) FOUND$/.exec(answer)?.[1];
    if (virus) return { result: 'INFECTED', virus };
    if (answer === 'stream: OK' && sent === expectedBytes) return { result: 'CLEAN' };
    throw new Error(`The virus scanner did not finish: ${answer.slice(0, 200)}`);
  } catch (err) {
    throw new Error(`${(err as Error).message} (${sent} of ${expectedBytes} bytes sent)`);
  } finally {
    source.destroy();
  }
}

export async function pingScanner(times: TScanTimes = PING_TIMES): Promise<void> {
  const { answer } = await talk(async (socket) => void socket.write('zPING\0'), times);
  if (answer !== 'PONG') throw new Error('The virus scanner is not ready');
}
