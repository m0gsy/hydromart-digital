#!/usr/bin/env node
// CI gate for the shared node_modules base (docker/node-base.Dockerfile). Fails when
//   - a service Dockerfile's `node-base` block differs from the canonical file;
//   - a service whose runtime is `FROM node-base` is missing from the base's COPY list of
//     package.json files (its dependencies would be absent from the image: a crash at runtime);
//   - one of the NestJS service images does not use the base (Dockerfile or images.yml entry);
//   - images.yml has no `node-base` job that `build` waits for.
//   node scripts/check-node-base.mjs [<repo root>]
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { baseServiceDirs, canonicalBlock, currentBlock, matrixEntries } from './lib/node-base.mjs';

const root = process.argv[2] ?? '.';
const problems = [];
const want = canonicalBlock(root);
const inBase = baseServiceDirs(root);
const { doc, entries } = matrixEntries(root);
if (entries.length === 0) problems.push('images.yml: no services/* entries in the build matrix');

for (const { service, dockerfile, base } of entries) {
  const text = readFileSync(join(root, dockerfile), 'utf8').replace(/\r\n/g, '\n');
  if (base !== 'node') problems.push(`images.yml: ${service} has no \`base: node\`, so it is not built on the shared base`);
  if (!/^FROM node-base AS runtime\s*$/m.test(text)) {
    problems.push(`${dockerfile}: runtime stage is not \`FROM node-base AS runtime\``);
  }
  const cur = currentBlock(text);
  if (!cur) {
    problems.push(`${dockerfile}: no node-base block between the marker lines`);
  } else if (cur.lines.slice(cur.s + 1, cur.e).join('\n') !== want) {
    problems.push(`${dockerfile}: node-base block differs from docker/node-base.Dockerfile (run node scripts/sync-node-base.mjs)`);
  }
  const dir = dockerfile.split('/')[1];
  if (!inBase.has(dir)) {
    problems.push(`docker/node-base.Dockerfile: no COPY of ${dir}/package.json, so ${service}'s dependencies would be missing at runtime`);
  }
}

const jobs = doc?.jobs ?? {};
const needs = [jobs.build?.needs ?? []].flat();
if (!jobs['node-base']) problems.push('images.yml: no `node-base` job');
if (!needs.includes('node-base')) problems.push('images.yml: `build` does not need `node-base`');

if (problems.length > 0) {
  console.error(problems.map((p) => `check-node-base: ${p}`).join('\n'));
  process.exit(1);
}
console.log(`check-node-base: ${entries.length} service images use the shared base`);
