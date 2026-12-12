import { continueRender, delayRender, staticFile } from 'remotion';
// Plus Jakarta Sans (OFL), variable latin subset, vendored in public/fonts (the sandbox Chrome cannot reach Google Fonts)
export const fontFamily = 'Jakarta';
const h = delayRender('font');
new FontFace(fontFamily, `url(${staticFile('fonts/jakarta.woff2')})`, { weight: '200 800' })
  .load().then((f) => { document.fonts.add(f); continueRender(h); }).catch(() => continueRender(h));
export const C = { blue: '#1456A8', navy: '#0B2A5B', green: '#4FB52B', pale: '#EAF4FF', amber: '#FFB020', red: '#E5484D', white: '#FFFFFF' };
export const W = 1080;
export const H = 1920;
export const FPS = 30;
