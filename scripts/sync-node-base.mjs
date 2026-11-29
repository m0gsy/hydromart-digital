#!/usr/bin/env node
// Writes docker/node-base.Dockerfile into every NestJS service Dockerfile as its `node-base`
// stage, between the marker lines. First run on a Dockerfile inserts the block above its first
// FROM line; later runs replace what is between the markers.
//   node scripts/sync-node-base.mjs
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { END, START, canonicalBlock, currentBlock, matrixEntries } from './lib/node-base.mjs';

const root = process.argv[2] ?? '.';
const block = [START, canonicalBlock(root), END].join('\n');
for (const { dockerfile } of matrixEntries(root).entries) {
  const path = join(root, dockerfile);
  const text = readFileSync(path, 'utf8');
  const crlf = text.includes('\r\n');
  const cur = currentBlock(text);
  let out;
  if (cur) {
    out = [...cur.lines.slice(0, cur.s), block, ...cur.lines.slice(cur.e + 1)].join('\n');
  } else {
    const lines = text.replace(/\r\n/g, '\n').split('\n');
    // Above the builder stage's own comment header, if there is one, so the block sits first.
    const at = lines.findIndex((l) => /^FROM\s/.test(l));
    let top = at;
    while (top > 0 && /^#/.test(lines[top - 1]) && !/^# syntax=/.test(lines[top - 1])) top -= 1;
    out = [...lines.slice(0, top), block, '', ...lines.slice(top)].join('\n');
  }
  writeFileSync(path, crlf ? out.replace(/\n/g, '\r\n') : out);
  console.log(`synced ${dockerfile}`);
}
