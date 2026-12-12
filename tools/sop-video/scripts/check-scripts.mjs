// Validates data/scripts/*.json against the shape/limits in data/SCRIPT_GUIDE.md. Exits 1 on problems.
import { readdirSync, readFileSync } from 'node:fs';
const ICONS = 'galon drop hands check cross stop clipboard truck tank phone plus shirt clock eye'.split(' ');
const BADGES = ['check', 'cross', 'stop', 'plus'];
const wc = (s) => s.trim().split(/\s+/).length;
let bad = 0;
const err = (n, m) => { bad++; console.log(n, m); };
const icon = (n, i) => { const [a, b] = String(i).split('+'); if (!ICONS.includes(a) || (b && !BADGES.includes(b))) err(n, `bad icon ${i}`); };
for (const f of readdirSync('data/scripts').filter((f) => /^\d{3}\.json$/.test(f)).sort()) {
  const n = f.slice(0, 3);
  let s;
  try { s = JSON.parse(readFileSync(`data/scripts/${f}`, 'utf8')); } catch (e) { err(n, 'invalid json'); continue; }
  if (s.no !== n) err(n, `no=${s.no}`);
  if (!s.judul || !s.hook) err(n, 'judul/hook missing');
  if (!Array.isArray(s.steps) || s.steps.length < 3 || s.steps.length > 8) err(n, `steps=${s.steps?.length}`);
  for (const [i, st] of (s.steps ?? []).entries()) {
    if (!st.t || !st.say) err(n, `step ${i + 1} empty`);
    else {
      icon(n, st.icon);
      if (wc(st.t) > 6) err(n, `step ${i + 1} title long (${wc(st.t)}w)`);
      if (wc(st.say) > 55) err(n, `step ${i + 1} say long (${wc(st.say)}w)`);
    }
  }
  if (s.warn) { icon(n, s.warn.icon); if (!s.warn.t || !s.warn.say || wc(s.warn.t) > 6) err(n, 'warn bad'); }
  if (!s.outro?.t || !s.outro?.say || !(s.outro.items?.length >= 2 && s.outro.items.length <= 4)) err(n, 'outro bad');
}
console.log(bad ? `${bad} problem(s)` : 'all scripts ok');
process.exit(bad ? 1 : 0);
