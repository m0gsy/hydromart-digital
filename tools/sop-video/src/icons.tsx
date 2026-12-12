import React from 'react';
import { C } from './theme';

// All icons: 200x200 viewBox, `p` = 0..1 entrance progress, `f` = frame for idle loops.
type P = { p: number; f: number };
const S = { strokeLinecap: 'round', strokeLinejoin: 'round' } as const;

const Galon: React.FC<P> = ({ p, f }) => {
  const level = 150 - 85 * p;
  const wave = Math.sin(f / 6) * 4;
  return (
    <g>
      <clipPath id="gb"><path d="M70 60 h60 q18 10 18 40 v70 q0 12-12 12 h-72 q-12 0-12-12 v-70 q0-30 18-40z" /></clipPath>
      <rect x="82" y="26" width="36" height="22" rx="6" fill={C.green} />
      <path d="M70 60 h60 q18 10 18 40 v70 q0 12-12 12 h-72 q-12 0-12-12 v-70 q0-30 18-40z" fill="#fff" stroke={C.blue} strokeWidth="6" {...S} />
      <g clipPath="url(#gb)"><path d={`M40 ${level} q30 ${wave - 8} 60 0 t60 0 V190 H40z`} fill="#58B9F5" opacity=".85" /></g>
      <rect x="58" y="104" width="84" height="26" rx="5" fill={C.blue} />
      <text x="100" y="122" fontSize="11.5" fontWeight="800" fill="#fff" textAnchor="middle">HYDROMART</text>
    </g>
  );
};
const Drop: React.FC<P> = ({ p, f }) => (
  <g transform={`translate(0 ${Math.sin(f / 8) * 5})`}>
    <path d="M100 20 C130 66 150 92 150 122 a50 50 0 0 1 -100 0 C50 92 70 66 100 20z" fill="#58B9F5" stroke={C.blue} strokeWidth="6" {...S} />
    <path d="M78 118 a24 24 0 0 0 16 24" stroke="#fff" strokeWidth="7" fill="none" {...S} />
  </g>
);
const Hands: React.FC<P> = ({ p, f }) => (
  <g>
    <g transform={`translate(0 ${Math.sin(f / 5) * 3})`}>
      <rect x="62" y="92" width="76" height="70" rx="26" fill="#FFD3A8" stroke="#C98C5A" strokeWidth="5" />
      {[0, 1, 2, 3].map((i) => <rect key={i} x={64 + i * 18} y={42 + (i === 1 || i === 2 ? -8 : 0)} width="15" height={62} rx="7.5" fill="#FFD3A8" stroke="#C98C5A" strokeWidth="5" />)}
      <rect x="40" y="92" width="16" height="48" rx="8" fill="#FFD3A8" stroke="#C98C5A" strokeWidth="5" transform="rotate(-28 48 116)" />
    </g>
    {[[40, 60, 12], [150, 70, 9], [160, 120, 14], [34, 130, 8], [120, 30, 10]].map(([x, y, r], i) => {
      const t = ((f + i * 13) % 60) / 60;
      return <circle key={i} cx={x} cy={y - t * 30} r={r} fill="#fff" stroke="#58B9F5" strokeWidth="3" opacity={(1 - t) * p} />;
    })}
  </g>
);
const Check: React.FC<P> = ({ p }) => (
  <g>
    <circle cx="100" cy="100" r="78" fill={C.green} transform={`rotate(${-90} 100 100)`} />
    <path d="M62 104 l26 26 l52-58" stroke="#fff" strokeWidth="16" fill="none" {...S} strokeDasharray="150" strokeDashoffset={150 * (1 - Math.min(1, p * 1.4))} />
  </g>
);
const Cross: React.FC<P> = ({ p }) => (
  <g>
    <circle cx="100" cy="100" r="78" fill={C.red} />
    <path d="M70 70 L130 130 M130 70 L70 130" stroke="#fff" strokeWidth="16" {...S} strokeDasharray="90" strokeDashoffset={90 * (1 - Math.min(1, p * 1.4))} />
  </g>
);
const Stop: React.FC<P> = ({ f }) => (
  <g transform={`rotate(${Math.sin(f / 4) * 3} 100 100)`}>
    <polygon points="70,18 130,18 182,70 182,130 130,182 70,182 18,130 18,70" fill={C.red} stroke="#fff" strokeWidth="8" />
    <text x="100" y="116" fontSize="46" fontWeight="800" fill="#fff" textAnchor="middle">STOP</text>
  </g>
);
const Clipboard: React.FC<P> = ({ p }) => (
  <g>
    <rect x="46" y="30" width="108" height="150" rx="14" fill="#fff" stroke={C.blue} strokeWidth="6" />
    <rect x="74" y="20" width="52" height="24" rx="8" fill={C.blue} />
    {[0, 1, 2, 3].map((i) => {
      const q = Math.max(0, Math.min(1, p * 4 - i));
      return (
        <g key={i}>
          <path d={`M66 ${76 + i * 24} l7 7 l12-14`} stroke={C.green} strokeWidth="5" fill="none" {...S} opacity={q} />
          <rect x="96" y={72 + i * 24} width={42 * q} height="8" rx="4" fill="#B6C7DE" />
        </g>
      );
    })}
  </g>
);
const Truck: React.FC<P> = ({ f }) => (
  <g transform={`translate(${Math.sin(f / 10) * 4} 0)`}>
    <rect x="16" y="64" width="100" height="70" rx="8" fill={C.blue} />
    <path d="M116 84 h36 l24 30 v20 h-60z" fill={C.green} />
    <rect x="130" y="92" width="22" height="20" rx="3" fill="#EAF4FF" />
    {[56, 146].map((x) => <g key={x} transform={`translate(${x} 142) rotate(${f * 12})`}><circle r="17" fill={C.navy} /><circle r="6" fill="#fff" /><rect x="-2" y="-15" width="4" height="10" fill="#fff" /></g>)}
  </g>
);
const Tank: React.FC<P> = ({ p, f }) => (
  <g>
    <clipPath id="tk"><rect x="48" y="44" width="104" height="126" rx="16" /></clipPath>
    <rect x="48" y="44" width="104" height="126" rx="16" fill="#fff" stroke={C.blue} strokeWidth="6" />
    <g clipPath="url(#tk)"><path d={`M40 ${150 - 90 * p} q30 ${Math.sin(f / 6) * 6} 60 0 t60 0 V180 H40z`} fill="#58B9F5" /></g>
    <rect x="86" y="28" width="28" height="16" rx="4" fill={C.blue} />
  </g>
);
const Phone: React.FC<P> = ({ p }) => (
  <g>
    <rect x="58" y="16" width="84" height="168" rx="18" fill={C.navy} />
    <rect x="66" y="34" width="68" height="132" rx="6" fill="#EAF4FF" />
    <rect x="74" y="54" width={44 * Math.min(1, p * 2)} height="22" rx="8" fill="#fff" stroke="#B6C7DE" strokeWidth="2" />
    <rect x={126 - 46 * Math.min(1, Math.max(0, p * 2 - 0.6))} y="88" width={46 * Math.min(1, Math.max(0, p * 2 - 0.6))} height="22" rx="8" fill={C.green} />
    <rect x="74" y="122" width={40 * Math.min(1, Math.max(0, p * 2 - 1))} height="22" rx="8" fill="#fff" stroke="#B6C7DE" strokeWidth="2" />
  </g>
);
const Plus: React.FC<P> = ({ f }) => (
  <g transform={`scale(${1 + Math.sin(f / 7) * 0.04}) `} style={{ transformOrigin: '100px 100px' }}>
    <circle cx="100" cy="100" r="78" fill="#fff" stroke={C.red} strokeWidth="8" />
    <path d="M100 58 v84 M58 100 h84" stroke={C.red} strokeWidth="22" {...S} />
  </g>
);
const Shirt: React.FC<P> = ({ p }) => (
  <g>
    <path d="M60 36 L84 24 Q100 42 116 24 L140 36 L170 68 L148 92 L134 80 V166 H66 V80 L52 92 L30 68 Z" fill="#fff" stroke={C.blue} strokeWidth="6" {...S} />
    <path d="M84 24 Q100 42 116 24" stroke={C.green} strokeWidth="8" fill="none" {...S} />
    <text x="100" y="112" fontSize="11" fontWeight="800" fill={C.blue} textAnchor="middle" opacity={p}>HYDROMART</text>
  </g>
);
const Clock: React.FC<P> = ({ f }) => (
  <g>
    <circle cx="100" cy="100" r="78" fill="#fff" stroke={C.blue} strokeWidth="8" />
    <path d={`M100 100 L100 52`} stroke={C.navy} strokeWidth="8" {...S} transform={`rotate(${f * 2} 100 100)`} />
    <path d={`M100 100 L132 100`} stroke={C.green} strokeWidth="8" {...S} transform={`rotate(${f * 0.2} 100 100)`} />
    <circle cx="100" cy="100" r="7" fill={C.navy} />
  </g>
);
const Eye: React.FC<P> = ({ f }) => (
  <g transform={`translate(${Math.sin(f / 12) * 6} 0)`}>
    <circle cx="86" cy="86" r="48" fill="#EAF4FF" stroke={C.blue} strokeWidth="10" />
    <path d="M122 122 L168 168" stroke={C.blue} strokeWidth="16" {...S} />
    <path d="M62 86 q24-26 48 0 q-24 26-48 0z" fill="#fff" stroke={C.navy} strokeWidth="4" />
    <circle cx="86" cy="86" r="7" fill={C.navy} />
  </g>
);

const MAP: Record<string, React.FC<P>> = { galon: Galon, drop: Drop, hands: Hands, check: Check, cross: Cross, stop: Stop, clipboard: Clipboard, truck: Truck, tank: Tank, phone: Phone, plus: Plus, shirt: Shirt, clock: Clock, eye: Eye };
export const ICON_NAMES = Object.keys(MAP);

/** `icon` may be "main" or "main+badge" (badge: small check/cross/stop in the corner). */
export const Icon: React.FC<{ name: string; p: number; f: number; size: number }> = ({ name, p, f, size }) => {
  const [main, badge] = name.split('+');
  const A = MAP[main];
  const B = badge ? MAP[badge] : null;
  if (!A) throw new Error(`unknown icon ${name}`);
  return (
    <svg width={size} height={size} viewBox="0 0 200 200" style={{ overflow: 'visible' }}>
      <A p={p} f={f} />
      {B && <g transform="translate(112 112) scale(.5)"><B p={Math.max(0, p * 2 - 1)} f={f} /></g>}
    </svg>
  );
};
