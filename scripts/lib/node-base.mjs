// Shared by scripts/sync-node-base.mjs (writes) and scripts/check-node-base.mjs (the CI gate).
// docker/node-base.Dockerfile is the canonical shared base of the NestJS service images; each
// service Dockerfile carries a copy of it as its `node-base` stage, between two marker lines.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createRequire } from 'node:module';

const yaml = createRequire(import.meta.url)('js-yaml');

export const BASE_FILE = 'docker/node-base.Dockerfile';
export const START = '# >>> node-base (docker/node-base.Dockerfile; scripts/sync-node-base.mjs writes this) >>>';
export const END = '# <<< node-base <<<';

const lf = (text) => text.replace(/\r\n/g, '\n');

/** The base file from its FROM line on, with ` AS node-base` on that line. No trailing newline. */
export function canonicalBlock(root) {
  const lines = lf(readFileSync(join(root, BASE_FILE), 'utf8')).trimEnd().split('\n');
  const from = lines.findIndex((l) => /^FROM\s/.test(l));
  if (from < 0) throw new Error(`${BASE_FILE} has no FROM line`);
  const body = lines.slice(from);
  body[0] = `${body[0]} AS node-base`;
  return body.join('\n');
}

/** The services/<dir>/package.json files the base copies, as a set of <dir> names. */
export function baseServiceDirs(root) {
  const dirs = new Set();
  for (const m of lf(readFileSync(join(root, BASE_FILE), 'utf8')).matchAll(
    /^COPY\s+services\/([^/\s]+)\/package\.json\s/gm,
  )) {
    dirs.add(m[1]);
  }
  return dirs;
}

/** images.yml matrix entries that are NestJS service images: services/*, minus face (debian). */
export function matrixEntries(root) {
  const doc = yaml.load(readFileSync(join(root, '.github/workflows/images.yml'), 'utf8'));
  return {
    doc,
    entries: (doc?.jobs?.build?.strategy?.matrix?.include ?? []).filter(
      (e) => /^services\/[^/]+\/Dockerfile$/.test(e.dockerfile) && e.service !== 'face',
    ),
  };
}

/** The text between the markers, or null when a marker is missing or the pair is not one block. */
export function currentBlock(text) {
  const t = lf(text);
  const s = t.split('\n').indexOf(START);
  const e = t.split('\n').indexOf(END);
  if (s < 0 || e < s || t.split('\n').filter((l) => l === START).length !== 1) return null;
  return { lines: t.split('\n'), s, e };
}

export const fileExists = (root, p) => existsSync(join(root, p));
