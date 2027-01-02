import { createServer, Socket } from 'net';
import type { AddressInfo } from 'net';

/** A small clamd: understands PING and INSTREAM. `mode` says how it answers. */
export async function fakeClamd(port = 0) {
  const state = { mode: 'clean' as 'clean' | 'infected' | 'silent' | 'skipped' | 'hangup', limit: Infinity, files: [] as Buffer[], scans: 0, delayMs: 0 };
  const open = new Set<Socket>();
  const server = createServer((socket) => {
    open.add(socket);
    socket.on('close', () => open.delete(socket));
    socket.on('error', () => undefined);
    let buf = Buffer.alloc(0);
    let command = '';
    const pieces: Buffer[] = [];
    let size = 0;
    socket.on('data', (data) => {
      buf = Buffer.concat([buf, data]);
      if (!command) {
        const end = buf.indexOf(0);
        if (end < 0) return;
        command = buf.subarray(0, end).toString();
        buf = buf.subarray(end + 1);
        if (command === 'zPING') return void socket.end('PONG\0');
        state.scans++;
      }
      while (buf.length >= 4) {
        const n = buf.readUInt32BE(0);
        if (n === 0) {
          state.files.push(Buffer.concat(pieces));
          if (state.mode === 'silent') return;
          if (state.mode === 'hangup') return void socket.end();
          const text = { clean: 'stream: OK', infected: 'stream: Eicar-Signature FOUND', skipped: 'stream: Heuristics.Limits.Exceeded.MaxFileSize FOUND' }[state.mode];
          return void setTimeout(() => socket.end(`${text}\0`), state.delayMs);
        }
        if (buf.length < 4 + n) return;
        size += n;
        if (size > state.limit) {
          buf = Buffer.alloc(0);
          return void socket.end('INSTREAM size limit exceeded. ERROR\0');
        }
        pieces.push(buf.subarray(4, 4 + n));
        buf = buf.subarray(4 + n);
      }
    });
  });
  await new Promise<void>((resolve) => { server.listen(port, '127.0.0.1', resolve); });
  const stop = () => new Promise<void>((resolve) => {
    server.close(() => resolve());
    open.forEach((s) => s.destroy());
  });
  return { state, port: (server.address() as AddressInfo).port, stop };
}
