// Parse Buku I (SOP karyawan depot) from the PDF text into data/sops.json.
// usage: node scripts/parse-sop.mjs <path-to-pdf>   (needs pdftotext)
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';

const pdf = process.argv[2];
if (!pdf) throw new Error('usage: parse-sop.mjs <pdf>');
const text = execFileSync('pdftotext', ['-layout', pdf, '-'], { maxBuffer: 1 << 28 }).toString();
const lines = text.split('\n').map((l) => l.replace(/\f/g, ''));

// Buku I = from "BUKU I" cover up to the "BUKU II" cover.
const start = lines.findIndex((l) => /^\s*BAGIAN I\b/.test(l));
const end = lines.findIndex((l) => /^\s*BUKU II\s*$/.test(l));
const body = lines
  .slice(start, end)
  .filter((l) => !/^\s*(HYDROMART\s+\|\s+MASTER SOP|Versi draft|Dokumen panduan)/.test(l));

const sops = [];
let cur = null;
let section = null; // which field the continuation lines belong to
for (const raw of body) {
  const l = raw.trim();
  const head = l.match(/^SOP (\d+)\.\s*(.+)$/);
  if (head) {
    cur = { no: head[1].padStart(3, '0'), judul: head[2], tujuan: '', eskalasi: '', langkah: [], diagram: [], frekuensi: '', catatan: '', perhatian: '', extra: [] };
    sops.push(cur);
    section = null;
    continue;
  }
  if (!cur || !l) continue;
  if (cur.tujuan === '' && !cur.langkah.length && section === null && /^[A-Z0-9 \/&(),.\-–]+$/.test(l) && !/^(PROSEDUR|DIAGRAM|CATATAN)/.test(l)) { cur.judul += ' ' + l; continue; }
  if (/^BAGIAN /.test(l)) { section = null; continue; }
  let m;
  if ((m = l.match(/^Tujuan:\s*(.*)/))) { cur.tujuan = m[1]; section = 'tujuan'; }
  else if ((m = l.match(/^(Ruang lingkup|Penanggung jawab):\s*(.*)/))) { cur.extra.push(`${m[1]}: ${m[2]}`); section = 'extra'; }
  else if (/^PROSEDUR KERJA/.test(l)) section = 'langkah';
  else if (/^DIAGRAM ALUR( SOP)?$/.test(l)) section = 'diagram';
  else if (/^CATATAN \/ BUKTI WAJIB/.test(l)) section = 'catatan';
  else if ((m = l.match(/^PIC dan pihak terkait:\s*(.*)/))) { cur.extra.push(`PIC: ${m[1]}`); section = 'extra'; }
  else if ((m = l.match(/^Pengendalian penting:\s*(.*)/))) { cur.perhatian = m[1]; section = 'perhatian'; }
  else if (/^Jika ditemukan kondisi tidak aman/.test(l)) { cur.eskalasi = l; section = 'eskalasi'; }
  else if ((m = l.match(/^Frekuensi:\s*(.*)/))) { cur.frekuensi = m[1]; section = 'frekuensi'; }
  else if ((m = l.match(/^Catatan\/laporan wajib:\s*(.*)/))) { cur.catatan = m[1]; section = 'catatan'; }
  else if ((m = l.match(/^PERHATIAN:\s*(.*)/))) { cur.perhatian = m[1]; section = 'perhatian'; }
  else if (section === 'langkah') {
    if ((m = l.match(/^(\d+)\.\s+(.*)/))) cur.langkah.push(m[2]);
    else cur.langkah[cur.langkah.length - 1] += ' ' + l;
  } else if (section === 'diagram') {
    // box labels sit on one row, separated by 2+ spaces; wrapped labels land on the next row
    cur.diagram.push(raw.trim().split(/\s{2,}/));
  } else if (section === 'extra') cur.extra[cur.extra.length - 1] += ' ' + l;
  else if (['tujuan', 'frekuensi', 'catatan', 'perhatian', 'eskalasi'].includes(section)) cur[section] += ' ' + l;
}
// diagram rows: if every row has the same width, join column-wise (wrapped labels); else keep first row
for (const s of sops) {
  const rows = s.diagram.filter((r) => r.length);
  const w = Math.max(...rows.map((r) => r.length), 0);
  s.diagram = rows.length === 1 || rows.every((r) => r.length === rows[0].length)
    ? Array.from({ length: rows[0]?.length ?? 0 }, (_, i) => rows.map((r) => r[i]).join(' '))
    : rows.find((r) => r.length === w) ?? [];
}
writeFileSync(new URL('../data/sops.json', import.meta.url), JSON.stringify(sops, null, 1));
console.log(sops.length, 'SOP');
for (const s of sops) if (!s.langkah.length || s.diagram.length < 2 || !s.tujuan) console.log('CHECK', s.no, s.judul, s.langkah.length, s.diagram);
