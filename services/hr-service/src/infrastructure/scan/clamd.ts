import { connect } from 'node:net';

const CHUNK = 64 * 1024;

/**
 * Asks clamd about one file (its INSTREAM command) and returns the name of what it found, or null for a
 * clean file. Rejects when there is no clear answer: no connection, a timeout, an ERROR reply, or a
 * connection that closes early. Only "OK" is clean.
 *
 * clamd answers nobody while it loads new signatures, about half a minute a few times a week, so the wait
 * is longer than that. It is shorter than the minute the web gives an upload (FILE_TIMEOUT_MS), so that the
 * person reads our answer and not the browser's.
 *
 * Node modules only, so scripts/check-hardened-boot.sh can run this very file against the real clamd.
 */
export function clamdFinds(host: string, port: number, body: Buffer, timeoutMs = 45_000): Promise<string | null> {
  return new Promise((resolve, reject) => {
    const socket = connect({ host, port });
    let reply = '';
    const done = (settle: () => void) => {
      clearTimeout(timer);
      socket.destroy();
      settle();
    };
    // One clock for the whole question. A socket's own timeout starts again with every byte.
    const timer = setTimeout(() => done(() => reject(new Error(`clamd gave no answer in ${timeoutMs} ms`))), timeoutMs);

    socket.on('connect', () => {
      socket.write('zINSTREAM\0');
      for (let at = 0; at < body.length; at += CHUNK) {
        const part = body.subarray(at, at + CHUNK);
        const size = Buffer.alloc(4);
        size.writeUInt32BE(part.length);
        socket.write(size);
        socket.write(part);
      }
      socket.write(Buffer.alloc(4)); // a part of length zero: that was all
    });
    socket.on('data', (data) => {
      reply += data.toString('latin1');
      if (!reply.includes('\0')) return;
      const answer = reply.slice(0, reply.indexOf('\0')).trim();
      const found = /^stream: (.+) FOUND$/.exec(answer)?.[1];
      done(() => {
        if (answer === 'stream: OK') resolve(null);
        else if (found) resolve(found);
        else reject(new Error(`clamd answered: ${answer.slice(0, 200)}`));
      });
    });
    socket.on('error', (error) => done(() => reject(error)));
    socket.on('close', () => done(() => reject(new Error('clamd closed the connection without an answer'))));
  });
}
