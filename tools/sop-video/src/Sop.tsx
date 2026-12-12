import React from 'react';
import { AbsoluteFill, Audio, Easing, Sequence, interpolate, spring, staticFile, useCurrentFrame, useVideoConfig } from 'remotion';
import { C, FPS, fontFamily } from './theme';
import { Icon } from './icons';
import { plan, type Scene } from './plan';
import type { Script, Timings } from './types';

export type Props = { script: Script; timings: Timings };

const pop = (f: number, delay = 0, damping = 12) => spring({ frame: f - delay, fps: FPS, config: { damping, stiffness: 140, mass: 0.7 } });

/** words rise in one after another */
const Words: React.FC<{ text: string; size: number; color: string; delay?: number; weight?: number; stagger?: number }> = ({ text, size, color, delay = 0, weight = 800, stagger = 3 }) => {
  const f = useCurrentFrame();
  return (
    <div style={{ display: 'flex', flexWrap: 'wrap', gap: `0 ${size * 0.28}px`, fontSize: size, lineHeight: 1.08, fontWeight: weight, color, letterSpacing: -size * 0.02 }}>
      {text.split(' ').map((w, i) => {
        const p = pop(f, delay + i * stagger);
        return <span key={i} style={{ display: 'inline-block', opacity: Math.min(1, p * 1.5), translate: `0 ${(1 - p) * size * 0.6}px`, rotate: `${(1 - p) * 4}deg` }}>{w}</span>;
      })}
    </div>
  );
};

/** spoken line shown as subtitle, words light up as they are said */
const Caption: React.FC<{ text: string; dur: number; dark?: boolean }> = ({ text, dur, dark }) => {
  const f = useCurrentFrame();
  const ws = text.split(' ');
  const spoken = Math.max(1, dur - 0.7 * FPS);
  return (
    <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px 12px', fontSize: ws.length > 34 ? 36 : ws.length > 24 ? 40 : 44, lineHeight: 1.28, fontWeight: 500 }}>
      {ws.map((w, i) => {
        const on = f >= 10 + (i / ws.length) * spoken;
        return <span key={i} style={{ color: dark ? (on ? '#fff' : 'rgba(255,255,255,.35)') : on ? C.navy : 'rgba(11,42,91,.28)' }}>{w}</span>;
      })}
    </div>
  );
};

const Blobs: React.FC<{ a: string; b: string }> = ({ a, b }) => {
  const f = useCurrentFrame();
  return (
    <AbsoluteFill style={{ overflow: 'hidden' }}>
      <div style={{ position: 'absolute', width: 900, height: 900, borderRadius: '50%', background: a, left: -300 + Math.sin(f / 50) * 40, top: -200 + Math.cos(f / 60) * 40 }} />
      <div style={{ position: 'absolute', width: 700, height: 700, borderRadius: '50%', background: b, right: -300 + Math.cos(f / 45) * 40, top: 520 + Math.sin(f / 55) * 50 }} />
    </AbsoluteFill>
  );
};

const Progress: React.FC<{ n: number; cur: number; dark?: boolean }> = ({ n, cur, dark }) => (
  <div style={{ position: 'absolute', top: 110, left: 80, right: 80, display: 'flex', gap: 8 }}>
    {Array.from({ length: n }, (_, i) => (
      <div key={i} style={{ flex: 1, height: 10, borderRadius: 5, background: dark ? 'rgba(255,255,255,.25)' : 'rgba(11,42,91,.14)', overflow: 'hidden' }}>
        <div style={{ width: i < cur ? '100%' : i === cur ? '55%' : 0, height: '100%', background: C.green }} />
      </div>
    ))}
  </div>
);

const Footer: React.FC<{ no: string; dark?: boolean }> = ({ no, dark }) => (
  <div style={{ position: 'absolute', left: 80, right: 80, bottom: 100, display: 'flex', justifyContent: 'space-between', fontSize: 28, fontWeight: 800, letterSpacing: 2, color: dark ? 'rgba(255,255,255,.6)' : 'rgba(11,42,91,.45)' }}>
    <span>HYDROMART</span><span>SOP {no}</span>
  </div>
);

/** circle reveal at scene start */
const Reveal: React.FC<{ color: string }> = ({ color }) => {
  const f = useCurrentFrame();
  const r = interpolate(f, [0, 14], [0, 2200], { extrapolateRight: 'clamp', easing: Easing.bezier(0.7, 0, 0.3, 1) });
  const hole = interpolate(f, [6, 20], [0, 2200], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp', easing: Easing.bezier(0.7, 0, 0.3, 1) });
  if (f > 20) return null;
  return <AbsoluteFill style={{ background: color, clipPath: `circle(${r}px at 50% 45%)`, maskImage: `radial-gradient(circle ${hole}px at 50% 45%, transparent 99%, #000 100%)`, WebkitMaskImage: `radial-gradient(circle ${hole}px at 50% 45%, transparent 99%, #000 100%)` }} />;
};

const StepScene: React.FC<{ s: Script; sc: Scene; total: number }> = ({ s, sc, total }) => {
  const f = useCurrentFrame();
  const step = s.steps[sc.idx];
  const ip = pop(f, 6, 9);
  return (
    <AbsoluteFill style={{ background: C.pale }}>
      <Blobs a="#D7EAFF" b="#DDF3D2" />
      <Progress n={total} cur={sc.idx} />
      <div style={{ position: 'absolute', right: 40, top: 150, fontSize: 700, fontWeight: 800, lineHeight: 0.85, color: 'transparent', WebkitTextStroke: `6px ${C.blue}22`, translate: `${(1 - pop(f, 0, 16)) * 300}px 0` }}>{sc.idx + 1}</div>
      <div style={{ position: 'absolute', left: 0, right: 0, top: 330, display: 'flex', justifyContent: 'center' }}>
        <div style={{ scale: String(0.4 + ip * 0.6), rotate: `${(1 - ip) * -12}deg`, opacity: Math.min(1, ip * 2) }}>
          <Icon name={step.icon} p={interpolate(f, [8, 40], [0, 1], { extrapolateRight: 'clamp', extrapolateLeft: 'clamp' })} f={f} size={560} />
        </div>
      </div>
      <div style={{ position: 'absolute', left: 80, right: 80, top: 1000 }}>
        <div style={{ display: 'inline-block', background: C.green, color: '#fff', fontWeight: 800, fontSize: 32, padding: '8px 26px', borderRadius: 40, marginBottom: 26, scale: String(pop(f, 4)) }}>Langkah {sc.idx + 1}</div>
        <Words text={step.t} size={92} color={C.navy} delay={8} />
      </div>
      <div style={{ position: 'absolute', left: 80, right: 80, top: 1400 }}><Caption text={step.say} dur={sc.frames} /></div>
      <Footer no={s.no} />
    </AbsoluteFill>
  );
};

const IntroScene: React.FC<{ s: Script; sc: Scene }> = ({ s, sc }) => {
  const f = useCurrentFrame();
  const dropY = interpolate(f, [0, 26], [-500, 0], { extrapolateRight: 'clamp', easing: Easing.in(Easing.quad) });
  return (
    <AbsoluteFill style={{ background: `linear-gradient(160deg, ${C.blue}, ${C.navy})` }}>
      <Blobs a="rgba(88,185,245,.18)" b="rgba(79,181,43,.22)" />
      <div style={{ position: 'absolute', left: 80, top: 190, display: 'flex', alignItems: 'center', gap: 18, scale: String(pop(f, 0)), transformOrigin: 'left center' }}>
        <div style={{ background: C.green, color: '#fff', fontWeight: 800, fontSize: 40, padding: '10px 30px', borderRadius: 50 }}>SOP {s.no}</div>
        <div style={{ color: 'rgba(255,255,255,.7)', fontWeight: 800, fontSize: 30, letterSpacing: 3 }}>KARYAWAN DEPOT</div>
      </div>
      <div style={{ position: 'absolute', left: 0, right: 0, top: 360, display: 'flex', justifyContent: 'center' }}>
        <div style={{ position: 'relative' }}>
          <div style={{ scale: String(0.8 + 0.2 * pop(f, 10)) }}><Icon name="galon" p={interpolate(f, [26, 90], [0, 1], { extrapolateRight: 'clamp', extrapolateLeft: 'clamp' })} f={f} size={520} /></div>
          {f < 26 && <div style={{ position: 'absolute', left: 190, top: -40, translate: `0 ${dropY}px` }}><Icon name="drop" p={1} f={0} size={140} /></div>}
        </div>
      </div>
      <div style={{ position: 'absolute', left: 80, right: 80, top: 960 }}>
        <Words text={s.judul} size={118} color="#fff" delay={12} stagger={4} />
      </div>
      <div style={{ position: 'absolute', left: 80, right: 80, top: 1400 }}><Caption text={sc.text} dur={sc.frames} dark /></div>
      <div style={{ position: 'absolute', left: 80, bottom: 100, color: C.green, fontWeight: 800, fontSize: 32, letterSpacing: 3 }}>HALAL DAN HIGIENIS</div>
    </AbsoluteFill>
  );
};

const WarnScene: React.FC<{ s: Script; sc: Scene }> = ({ s, sc }) => {
  const f = useCurrentFrame();
  const w = s.warn!;
  const shake = f < 24 ? Math.sin(f * 2.2) * (24 - f) * 0.6 : 0;
  return (
    <AbsoluteFill style={{ background: '#FFF4E0' }}>
      <Blobs a="#FFE1A8" b="#FFD0D0" />
      <div style={{ position: 'absolute', left: 0, right: 0, top: 260, display: 'flex', justifyContent: 'center', translate: `${shake}px 0` }}>
        <div style={{ scale: String(0.3 + 0.7 * pop(f, 0, 8)) }}><Icon name={w.icon} p={1} f={f} size={520} /></div>
      </div>
      <div style={{ position: 'absolute', left: 80, right: 80, top: 930 }}>
        <div style={{ display: 'inline-block', background: C.red, color: '#fff', fontWeight: 800, fontSize: 32, padding: '8px 26px', borderRadius: 40, marginBottom: 26 }}>Awas, ini penting</div>
        <Words text={w.t} size={92} color={C.navy} delay={8} />
      </div>
      <div style={{ position: 'absolute', left: 80, right: 80, top: 1400 }}><Caption text={sc.text} dur={sc.frames} /></div>
      <Footer no={s.no} />
    </AbsoluteFill>
  );
};

const OutroScene: React.FC<{ s: Script; sc: Scene }> = ({ s, sc }) => {
  const f = useCurrentFrame();
  return (
    <AbsoluteFill style={{ background: `linear-gradient(200deg, ${C.navy}, ${C.blue})` }}>
      <Blobs a="rgba(79,181,43,.2)" b="rgba(88,185,245,.16)" />
      <div style={{ position: 'absolute', left: 80, right: 80, top: 190 }}>
        <Words text={s.outro.t} size={96} color="#fff" delay={4} />
      </div>
      <div style={{ position: 'absolute', left: 80, right: 80, top: 560, display: 'flex', flexDirection: 'column', gap: 22 }}>
        {s.outro.items.map((it, i) => {
          const p = pop(f, 16 + i * 7);
          return (
            <div key={i} style={{ display: 'flex', alignItems: 'center', gap: 26, background: 'rgba(255,255,255,.1)', borderRadius: 28, padding: '24px 32px', opacity: Math.min(1, p * 2), translate: `${(1 - p) * 220}px 0` }}>
              <div style={{ width: 54, height: 54, borderRadius: 27, background: C.green, display: 'grid', placeItems: 'center', color: '#fff', fontSize: 34, fontWeight: 800, flex: 'none' }}>✓</div>
              <div style={{ color: '#fff', fontSize: 44, fontWeight: 800 }}>{it}</div>
            </div>
          );
        })}
      </div>
      <div style={{ position: 'absolute', left: 80, right: 80, top: 1400 }}><Caption text={sc.text} dur={sc.frames} dark /></div>
      <div style={{ position: 'absolute', left: 80, bottom: 100, color: C.green, fontWeight: 800, fontSize: 32, letterSpacing: 3 }}>HYDROMART · HALAL DAN HIGIENIS</div>
    </AbsoluteFill>
  );
};

export const Sop: React.FC<Props> = ({ script, timings }) => {
  useVideoConfig();
  const scenes = plan(script, timings);
  let at = 0;
  return (
    <AbsoluteFill style={{ fontFamily }}>
      {scenes.map((sc) => {
        const from = at;
        at += sc.frames;
        const bg = sc.kind === 'warn' ? '#FFB020' : sc.kind === 'step' ? '#4FB52B' : '#1456A8';
        return (
          <Sequence key={sc.key} from={from} durationInFrames={sc.frames}>
            {sc.kind === 'intro' && <IntroScene s={script} sc={sc} />}
            {sc.kind === 'step' && <StepScene s={script} sc={sc} total={script.steps.length} />}
            {sc.kind === 'warn' && <WarnScene s={script} sc={sc} />}
            {sc.kind === 'outro' && <OutroScene s={script} sc={sc} />}
            {sc.kind !== 'intro' && <Reveal color={bg} />}
            {timings[sc.key] !== undefined && <Sequence from={8}><Audio src={staticFile(`audio/${script.no}/${sc.key}.mp3`)} /></Sequence>}
          </Sequence>
        );
      })}
    </AbsoluteFill>
  );
};
