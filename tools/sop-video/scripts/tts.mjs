// usage: ELEVENLABS_API_KEY=sk_... node scripts/tts.mjs 011 [voiceId]
// Writes public/audio/NNN/<scene>.mp3 and data/timings/NNN.json (seconds per scene).
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';

const [no, voice = process.env.ELEVENLABS_VOICE_ID] = process.argv.slice(2);
const key = process.env.ELEVENLABS_API_KEY;
if (!no || !key || !voice) throw new Error('need SOP no, ELEVENLABS_API_KEY and a voice id');
const sc = JSON.parse(readFileSync(`data/scripts/${no}.json`, 'utf8'));
const sp = (o) => o.tts ?? o.say;
const lines = { intro: sc.hookTts ?? sc.hook, ...Object.fromEntries(sc.steps.map((s, i) => [`s${i + 1}`, sp(s)])), ...(sc.warn ? { warn: sp(sc.warn) } : {}), outro: sp(sc.outro) };
mkdirSync(`public/audio/${no}`, { recursive: true });
const timings = {};
for (const [k, text] of Object.entries(lines)) {
  const r = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${voice}?output_format=mp3_44100_128`, {
    method: 'POST',
    headers: { 'xi-api-key': key, 'content-type': 'application/json' },
    body: JSON.stringify({ text, model_id: 'eleven_multilingual_v2', language_code: 'id', voice_settings: { stability: 0.4, similarity_boost: 0.8, style: 0.35 } }),
  });
  if (!r.ok) throw new Error(`${k}: ${r.status} ${await r.text()}`);
  const f = `public/audio/${no}/${k}.mp3`;
  writeFileSync(f, Buffer.from(await r.arrayBuffer()));
  timings[k] = Number(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', f]).toString());
  console.log(k, timings[k].toFixed(1) + 's');
}
writeFileSync(`data/timings/${no}.json`, JSON.stringify(timings, null, 1));
