// Self-test of the staging AI web's one door out (infra/aiweb-staging/tts-proxy/proxy.mjs): a CONNECT to
// api.elevenlabs.io:443 gets a tunnel that carries bytes both ways; every other CONNECT (another host, another port,
// an address, a look-alike name) and every plain request but GET /health is refused, and nothing is dialled for them;
// a DNS answer inside the box is never dialled; a client that leaves early takes its upstream with it.
//
//   node scripts/aiweb-staging-tts-proxy.test.mjs
import assert from 'node:assert/strict';
import { request } from 'node:http';
import net from 'node:net';
import { test } from 'node:test';

import { createProxy, dial, publicLookup } from '../infra/aiweb-staging/tts-proxy/proxy.mjs';

/** The proxy on a free port, with the upstream dial pointed at a local echo server (or a refused port). */
async function boot({ upstreamUp = true } = {}) {
  const dialled = [];
  const echo = net.createServer((s) => s.on('data', (d) => s.write(`echo:${d}`)));
  await new Promise((r) => echo.listen(0, '127.0.0.1', r));
  const echoPort = echo.address().port;
  const logs = [];
  const proxy = createProxy({
    connectTo: (port, host) => {
      dialled.push(`${host}:${port}`);
      return net.connect(echoPort, '127.0.0.1');
    },
    log: (line) => logs.push(line),
  });
  await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
  const port = proxy.address().port;
  // Freed only now: a port freed earlier can be the one the proxy is given, and it would then reach itself.
  if (!upstreamUp) await new Promise((r) => echo.close(r));
  const close = async () => {
    proxy.closeAllConnections?.();
    await new Promise((r) => proxy.close(r));
    if (upstreamUp) await new Promise((r) => echo.close(r));
  };
  return { port, dialled, logs, close };
}

/** A raw CONNECT; resolves with the status line and the socket (still open on a 200). */
function connect(port, target) {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, method: 'CONNECT', path: target });
    req.on('connect', (res, socket) => resolve({ status: res.statusCode, socket }));
    req.on('error', reject);
    req.end();
  });
}

const plain = (port, method, path) =>
  new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, method, path }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', reject);
    req.end();
  });

test('a CONNECT to api.elevenlabs.io:443 gets a tunnel that carries bytes both ways', async () => {
  const p = await boot();
  try {
    const { status, socket } = await connect(p.port, 'api.elevenlabs.io:443');
    assert.equal(status, 200);
    const back = await new Promise((r) => {
      socket.once('data', (d) => r(String(d)));
      socket.write('hello');
    });
    assert.equal(back, 'echo:hello');
    socket.destroy();
    assert.deepEqual(p.dialled, ['api.elevenlabs.io:443']);
  } finally {
    await p.close();
  }
});

test('every other CONNECT is refused with 403 and nothing is dialled', async () => {
  const p = await boot();
  try {
    for (const target of ['ai.hydromart-digital.com:443', 'api.elevenlabs.io:80', 'api.elevenlabs.io:4433', 'API.ELEVENLABS.IO:443', 'api.elevenlabs.io.evil.test:443', 'api.elevenlabs.io', '1.1.1.1:443', '127.0.0.1:22', '[::1]:443']) {
      const { status, socket } = await connect(p.port, target);
      assert.equal(status, 403, target);
      socket.destroy();
    }
    // Request lines Node's parser does not take at all: 400 before the proxy sees them.
    for (const target of ['evil.test:443#api.elevenlabs.io:443']) {
      const { status, socket } = await connect(p.port, target);
      assert.ok([400, 403].includes(status), `${target}: ${status}`);
      socket.destroy();
    }
    assert.deepEqual(p.dialled, []);
    assert.ok(p.logs.every((l) => l.startsWith('tts-proxy: refused CONNECT ')));
  } finally {
    await p.close();
  }
});

test('plain requests are refused but the health check, which answers 200', async () => {
  const p = await boot();
  try {
    assert.equal(await plain(p.port, 'GET', '/health'), 200);
    for (const [method, path] of [['GET', '/'], ['POST', '/health'], ['GET', 'http://api.elevenlabs.io/v1/models'], ['GET', 'http://ai.hydromart-digital.com/']]) {
      assert.equal(await plain(p.port, method, path), 403, `${method} ${path}`);
    }
    assert.deepEqual(p.dialled, []);
  } finally {
    await p.close();
  }
});

test('an upstream that does not answer is a 502, said once', async () => {
  const p = await boot({ upstreamUp: false });
  try {
    const { status, socket } = await connect(p.port, 'api.elevenlabs.io:443');
    assert.equal(status, 502);
    socket.destroy();
    assert.equal(p.logs.length, 1);
    assert.match(p.logs[0], /^tts-proxy: api\.elevenlabs\.io did not answer \(ECONNREFUSED\)$/);
  } finally {
    await p.close();
  }
});

test('a DNS answer that is not a public address is never dialled', async () => {
  const ask = (host, all) => new Promise((resolve) => publicLookup(host, { all }, (error, address) => resolve(error ? error.code : address)));
  for (const host of ['localhost', '127.0.0.1', '10.1.2.3', '172.20.0.3', '192.168.1.1', '100.64.1.1', '169.254.169.254', '0.0.0.0', '::1', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1', '::ffff:10.0.0.1', '::127.0.0.1', '2002:7f00:1::', '192.0.2.1', '203.0.113.9', '2001:db8::1']) {
    assert.equal(await ask(host, false), 'ENOTPUBLIC', host);
    assert.equal(await ask(host, true), 'ENOTPUBLIC', `${host} (all)`);
  }
  assert.equal(await ask('1.1.1.1', false), '1.1.1.1');
  assert.deepEqual(await ask('1.1.1.1', true), [{ address: '1.1.1.1', family: 4 }]);
  assert.equal(await ask('::ffff:1.1.1.1', false), '::ffff:1.1.1.1');
  assert.equal(await ask('2606:4700:4700::1111', false), '2606:4700:4700::1111');
  // The proxy's own dial goes through it: a name that resolves inside the box fails before any connection.
  const code = await new Promise((resolve) => dial(443, 'localhost').once('error', (e) => resolve(e.code)).once('connect', () => resolve('connected')));
  assert.equal(code, 'ENOTPUBLIC');
});

test('a client that leaves before the upstream answers takes the upstream with it; at most 64 connections', { timeout: 10_000 }, async () => {
  const upstream = new net.Socket(); // never connects: the upstream still being dialled
  const proxy = createProxy({ connectTo: () => upstream, log: () => {} });
  assert.equal(proxy.maxConnections, 64);
  await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
  try {
    const req = request({ host: '127.0.0.1', port: proxy.address().port, method: 'CONNECT', path: 'api.elevenlabs.io:443' });
    req.on('error', () => {});
    req.end();
    await new Promise((r) => proxy.once('connect', () => setImmediate(r)));
    req.destroy();
    for (let i = 0; i < 50 && !upstream.destroyed; i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(upstream.destroyed, true);
  } finally {
    proxy.closeAllConnections?.();
    await new Promise((r) => proxy.close(r));
  }
});
