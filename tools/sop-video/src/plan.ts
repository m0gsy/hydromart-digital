import { FPS } from './theme';
import type { Script, Timings } from './types';

export type Scene = { key: string; frames: number; kind: 'intro' | 'step' | 'warn' | 'outro'; idx: number; text: string };

const words = (s: string) => s.trim().split(/\s+/).length;
// ponytail: ~2.6 words/s speaking-rate guess used until real TTS durations exist
const est = (s: string) => words(s) / 2.6 + 0.9;

export function plan(script: Script, timings: Timings): Scene[] {
  const mk = (key: string, kind: Scene['kind'], idx: number, text: string): Scene => ({
    key, kind, idx, text,
    frames: Math.round(((timings[key] ?? est(text)) + 0.7) * FPS), // 0.7s breathing room after each line
  });
  return [
    mk('intro', 'intro', 0, script.hook),
    ...script.steps.map((s, i) => mk(`s${i + 1}`, 'step', i, s.say)),
    ...(script.warn ? [mk('warn', 'warn', 0, script.warn.say)] : []),
    mk('outro', 'outro', 0, script.outro.say),
  ];
}
export const totalFrames = (s: Script, t: Timings) => plan(s, t).reduce((a, x) => a + x.frames, 0);
