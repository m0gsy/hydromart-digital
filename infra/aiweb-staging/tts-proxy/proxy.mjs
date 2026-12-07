// The staging AI web's one door out (owner, 8 Dec 2026, "Proxy 1 alamat"): an HTTP CONNECT proxy that opens a tunnel to
// api.elevenlabs.io:443 and to nothing else, so "Dengar narasi" and the render's narration work on staging while the app
// itself stays on internal networks. The app reaches it over `private` (HTTPS_PROXY, NODE_USE_ENV_PROXY=1: Node's own
// fetch goes through it); it alone sits on `egress-tts`, its way out. TLS runs end to end between the app and ElevenLabs:
// the proxy sees a host name and bytes, never the key or the text.
//
// Refused, with 403: a CONNECT to any other host or port (an IP address, production's host, api.elevenlabs.io:80 ...),
// and every plain HTTP request but GET /health (the healthcheck). A tunnel idle for two minutes is closed: a narration
// call ends in one (the app gives up after 60 s). The DNS answer for the one host must be a public address (a poisoned or
// rebinding answer pointing inside the box dials nothing), and at most 64 connections are open at once.
//
//   node proxy.mjs          (port 3128; PROXY_PORT for the tests)
import dns from 'node:dns';
import http from 'node:http';
import net from 'node:net';
import { pathToFileURL } from 'node:url';

export const ALLOWED_HOST = 'api.elevenlabs.io';
export const ALLOWED_PORT = 443;
const IDLE_MS = 120_000;

// What a DNS answer may not be: loopback, private, shared, link-local, documentation, benchmark, multicast and reserved
// space, and the IPv6 equivalents with NAT64, 6to4 and the IPv4-compatible ::a.b.c.d. (The box's Docker networks are
// all in 172.17-172.24, Docker's default pools: 8 Dec 2026.) An IPv4-mapped answer (::ffff:a.b.c.d) is judged as its IPv4
// address (publicLookup), never by a ::ffff:0:0/96 rule: BlockList also checks every IPv4 address against IPv6 rules in
// that mapped form.
const NOT_PUBLIC = new net.BlockList();
for (const [address, prefix] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3]]) {
  NOT_PUBLIC.addSubnet(address, prefix, 'ipv4');
}
for (const [address, prefix] of [['::', 96], ['64:ff9b::', 96], ['2001:db8::', 32], ['2002::', 16], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8]]) {
  NOT_PUBLIC.addSubnet(address, prefix, 'ipv6');
}

/** dns.lookup that answers public addresses only: net.connect's `lookup`, asked with or without `all`. */
export function publicLookup(hostname, options, callback) {
  dns.lookup(hostname, { ...options, all: true }, (error, addresses) => {
    if (error) return callback(error);
    const ok = addresses.filter((a) => {
      const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(a.address)?.[1];
      return mapped ? !NOT_PUBLIC.check(mapped, 'ipv4') : !NOT_PUBLIC.check(a.address, a.family === 6 ? 'ipv6' : 'ipv4');
    });
    if (ok.length === 0) return callback(Object.assign(new Error(`${hostname} resolved to no public address`), { code: 'ENOTPUBLIC' }));
    if (options?.all) return callback(null, ok);
    callback(null, ok[0].address, ok[0].family);
  });
}

/** The upstream socket: the one host, through publicLookup. */
export const dial = (port, host) => net.connect({ port, host, lookup: publicLookup });

/**
 * The proxy. `connectTo` opens the upstream socket (net.connect; the tests point it at a local server instead of the
 * real host). The target is checked as the exact text of the CONNECT line, never as a parsed URL.
 */
export function createProxy({ connectTo = dial, log = (line) => console.error(line) } = {}) {
  const server = http.createServer((req, res) => {
    const health = req.method === 'GET' && req.url === '/health';
    res.writeHead(health ? 200 : 403, { 'content-type': 'text/plain' }).end(health ? 'ok' : 'forbidden');
  });
  server.on('connect', (req, client, head) => {
    if (req.url !== `${ALLOWED_HOST}:${ALLOWED_PORT}`) {
      log(`tts-proxy: refused CONNECT ${JSON.stringify(String(req.url).slice(0, 120))}`);
      client.end('HTTP/1.1 403 Forbidden\r\n\r\n');
      return;
    }
    let open = false;
    const upstream = connectTo(ALLOWED_PORT, ALLOWED_HOST);
    const close = () => {
      upstream.destroy();
      client.destroy();
    };
    upstream.once('connect', () => {
      open = true;
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length > 0) upstream.write(head);
      upstream.pipe(client);
      client.pipe(upstream);
    });
    upstream.on('error', (e) => {
      if (open) return close();
      log(`tts-proxy: ${ALLOWED_HOST} did not answer (${e.code ?? e.message})`);
      client.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
      upstream.destroy();
    });
    client.on('error', close);
    // A client gone before the upstream answers takes the upstream with it. http.Server keeps its sockets half-open, so
    // that is the client's 'end' (its 'close' never comes); once open, the pipes carry an end across.
    client.once('end', () => {
      if (!open) close();
    });
    for (const s of [upstream, client]) s.setTimeout(IDLE_MS, close);
  });
  // ponytail: one cap for every client on `private`; past it a new connection is dropped until one closes.
  server.maxConnections = 64;
  return server;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const port = Number(process.env.PROXY_PORT || 3128);
  createProxy().listen(port, '0.0.0.0', () => console.log(`tts-proxy: listening on ${port}; tunnels only to ${ALLOWED_HOST}:${ALLOWED_PORT}`));
}
