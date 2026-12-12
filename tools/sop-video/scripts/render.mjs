// usage: node scripts/render.mjs [no ...]   (default: all) — bundles once, renders N at a time, skips existing mp4 unless FORCE=1
import { bundle } from '@remotion/bundler';
import { renderMedia, selectComposition } from '@remotion/renderer';
import { existsSync, mkdirSync } from 'node:fs';
import { readdirSync } from 'node:fs';

const BROWSER = '/opt/pw-browsers/chromium_headless_shell-1243/chrome-headless-shell-linux64/chrome-headless-shell'; // ponytail: sandbox path
const PAR = Number(process.env.PAR ?? 2);
const all = readdirSync('data/scripts').filter((f) => /^\d{3}\.json$/.test(f)).map((f) => f.slice(0, 3)).sort();
const nos = process.argv.slice(2).length ? process.argv.slice(2) : all;
mkdirSync('out', { recursive: true });
const serveUrl = await bundle({ entryPoint: 'src/index.ts' });
const queue = nos.filter((n) => process.env.FORCE || !existsSync(`out/SOP-${n}.mp4`));
console.log(queue.length, 'to render');
const failed = [];
async function worker() {
  while (queue.length) {
    const n = queue.shift();
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const comp = await selectComposition({ serveUrl, id: `sop-${n}`, browserExecutable: BROWSER });
        await renderMedia({ composition: comp, serveUrl, codec: 'h264', crf: 24, outputLocation: `out/SOP-${n}.mp4`, browserExecutable: BROWSER, concurrency: 2, timeoutInMilliseconds: 120000 });
        console.log('done', n);
        break;
      } catch (e) {
        console.log('retry', n, String(e.message).slice(0, 120));
        if (attempt === 2) failed.push(n);
      }
    }
  }
}
await Promise.all(Array.from({ length: PAR }, worker));
console.log('failed:', failed.join(' ') || 'none');
