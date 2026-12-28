import { BadRequestException, ServiceUnavailableException } from '@nestjs/common';
import { AddressInfo, createServer, Server, Socket } from 'node:net';

import { HrConfigService } from '../../src/config/hr-config.service';
import { clamdFinds } from '../../src/infrastructure/scan/clamd';
import { ClamdFileScanAdapter } from '../../src/infrastructure/scan/clamd-file-scan.adapter';

/** Plays clamd: takes the INSTREAM command apart the way clamd does, then answers what the test says. */
function fakeClamd(answer: (body: Buffer, socket: Socket) => void): Server {
  return createServer((socket) => {
    const command = Buffer.from('zINSTREAM\0');
    let seen = Buffer.alloc(0);
    let answered = false;
    socket.on('error', () => undefined);
    socket.on('data', (data) => {
      seen = Buffer.concat([seen, data]);
      if (answered || seen.length < command.length) return;
      if (!seen.subarray(0, command.length).equals(command)) {
        answered = true;
        socket.end('UNKNOWN COMMAND\0');
        return;
      }
      const parts: Buffer[] = [];
      let at = command.length;
      while (at + 4 <= seen.length) {
        const size = seen.readUInt32BE(at);
        if (size === 0) {
          answered = true;
          answer(Buffer.concat(parts), socket);
          return;
        }
        if (at + 4 + size > seen.length) return;
        parts.push(seen.subarray(at + 4, at + 4 + size));
        at += 4 + size;
      }
    });
  });
}

describe('clamd (F-027)', () => {
  let server: Server;
  let port: number;
  const start = async (answer: (body: Buffer, socket: Socket) => void) => {
    server = fakeClamd(answer);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
  };
  const stop = () => new Promise<void>((resolve) => (server?.listening ? server.close(() => resolve()) : resolve()));
  const adapter = (host = '127.0.0.1') => {
    const it = new ClamdFileScanAdapter({ clamd: { host, port } } as HrConfigService);
    jest.spyOn(it['logger'], 'error').mockImplementation();
    jest.spyOn(it['logger'], 'warn').mockImplementation();
    return it;
  };
  afterEach(stop);

  it('sends the whole file, in parts, and lets a clean one through', async () => {
    const sent = Buffer.from(Array.from({ length: 200_000 }, (_, i) => i % 251));
    let got: Buffer = Buffer.alloc(0);
    await start((body, socket) => {
      got = body;
      socket.write('stream: O');
      setTimeout(() => socket.end('K\0'), 5); // an answer can arrive in pieces
    });
    await expect(adapter().assertClean(sent, 'hr-1')).resolves.toBeUndefined();
    expect(got.equals(sent)).toBe(true);
  });

  it('refuses a file clamd found something in', async () => {
    await start((_body, socket) => socket.end('stream: Win.Test.EICAR_HDB-1 FOUND\0'));
    const it = adapter();
    const error = await it.assertClean(Buffer.from('x'), 'hr-1').catch((e: Error) => e);
    expect(error).toBeInstanceOf(BadRequestException);
    expect((error as Error).message).toMatch(/program berbahaya/);
    // The refusal is a 400, which the audit trail does not keep: the log is what names the account.
    expect(it['logger'].warn).toHaveBeenCalledWith('An upload by hr-1 was refused: clamd found Win.Test.EICAR_HDB-1');
  });

  it.each([
    ['asks for a password', 'Heuristics.Encrypted.PDF', /kata sandi/],
    ['holds more than clamd reads', 'Heuristics.Limits.Exceeded.MaxFiles', /terlalu rumit/],
  ])('refuses a file that %s, without calling it malware', async (_label, found, words) => {
    await start((_body, socket) => socket.end(`stream: ${found} FOUND\0`));
    const error = await adapter().assertClean(Buffer.from('x'), 'hr-1').catch((e: Error) => e);
    expect(error).toBeInstanceOf(BadRequestException);
    expect((error as Error).message).toMatch(words);
  });

  it.each([
    ['an error', 'INSTREAM size limit exceeded. ERROR\0'],
    ['nothing it knows', 'stream: maybe\0'],
    ['a line that only holds the word OK', 'stream: OK but ERROR\0'],
    ['nothing at all', ''],
    ['half an answer', 'stream: OK'],
  ])('refuses with 503 when clamd answers %s', async (_label, answer) => {
    await start((_body, socket) => socket.end(answer));
    await expect(adapter().assertClean(Buffer.from('x'), 'hr-1')).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('refuses with 503 when nobody listens', async () => {
    await start(() => undefined);
    await stop();
    await expect(adapter().assertClean(Buffer.from('x'), 'hr-1')).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('stops waiting', async () => {
    await start(() => undefined);
    await expect(clamdFinds('127.0.0.1', port, Buffer.from('x'), 50)).rejects.toThrow('no answer in 50 ms');
  });

  it('scans nothing without a host: a laptop has no scanner', async () => {
    await expect(adapter('').assertClean(Buffer.from('x'), 'hr-1')).resolves.toBeUndefined();
  });
});
