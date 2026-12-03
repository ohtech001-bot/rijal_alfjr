// Generates icons/icon.svg (app logo): gold laurel wreath around "تحدّي 40" on the app's green.
// PNG sizes are then exported with a headless browser (see tools/export-icons.ps1).
import { writeFileSync, mkdirSync } from 'node:fs';

const S = 512, cx = 256, cy = 268, R = 158;
const rad = (d) => (d * Math.PI) / 180;
const f = (n) => n.toFixed(1);

function branch(from, to, step, dir) {
  // dir = +1 grows with increasing angle (left side), -1 decreasing (right side)
  let stem = '', leaves = '';
  const pts = [];
  for (let a = from; dir > 0 ? a <= to : a >= to; a += step * dir) pts.push(a);
  stem = pts.map((a, i) => `${i ? 'L' : 'M'}${f(cx + R * Math.cos(rad(a)))} ${f(cy + R * Math.sin(rad(a)))}`).join(' ');
  pts.forEach((a, i) => {
    if (i === 0) return;
    const bx = cx + R * Math.cos(rad(a)), by = cy + R * Math.sin(rad(a));
    const tangent = a + 90 * dir;                 // direction of growth
    const size = 1 - (i / pts.length) * 0.35;     // leaves get smaller towards the tip
    const ry = 25 * size, rx = 10 * size;
    for (const tilt of [-38, 38]) {
      const t = tangent + tilt;
      const lx = bx + ry * Math.cos(rad(t)), ly = by + ry * Math.sin(rad(t));
      leaves += `<ellipse cx="${f(lx)}" cy="${f(ly)}" rx="${f(rx)}" ry="${f(ry)}" transform="rotate(${f(t - 90)} ${f(lx)} ${f(ly)})"/>`;
    }
  });
  // tip leaf
  const end = pts[pts.length - 1], t = end + 90 * dir;
  const ex = cx + R * Math.cos(rad(end)), ey = cy + R * Math.sin(rad(end));
  const lx = ex + 17 * Math.cos(rad(t)), ly = ey + 17 * Math.sin(rad(t));
  leaves += `<ellipse cx="${f(lx)}" cy="${f(ly)}" rx="7" ry="17" transform="rotate(${f(t - 90)} ${f(lx)} ${f(ly)})"/>`;
  return { stem, leaves };
}

const L = branch(104, 246, 14, +1);
const Rt = branch(76, -66, 14, -1);

const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${S} ${S}" width="${S}" height="${S}">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#17855b"/><stop offset="1" stop-color="#0a3f2d"/>
    </linearGradient>
    <radialGradient id="glow" cx="0.5" cy="0.45" r="0.5">
      <stop offset="0" stop-color="#2fbf85" stop-opacity=".45"/><stop offset="1" stop-color="#2fbf85" stop-opacity="0"/>
    </radialGradient>
    <linearGradient id="gold" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#ffe9a6"/><stop offset=".55" stop-color="#f4b73f"/><stop offset="1" stop-color="#d18f12"/>
    </linearGradient>
  </defs>
  <rect width="${S}" height="${S}" fill="url(#bg)"/>
  <rect width="${S}" height="${S}" fill="url(#glow)"/>
  <g fill="url(#gold)">
    <path d="${L.stem}" fill="none" stroke="#e6a92e" stroke-width="5" stroke-linecap="round"/>
    <path d="${Rt.stem}" fill="none" stroke="#e6a92e" stroke-width="5" stroke-linecap="round"/>
    ${L.leaves}${Rt.leaves}
    <path transform="translate(256 110)" d="M0 -20 L5.9 -8.1 L19 -6.2 L9.5 3.1 L11.8 16.2 L0 10 L-11.8 16.2 L-9.5 3.1 L-19 -6.2 L-5.9 -8.1 Z"/>
  </g>
  <text x="256" y="212" text-anchor="middle" font-family="'Segoe UI', Tahoma, Arial, sans-serif" font-weight="700" font-size="50" fill="#ffffff" direction="rtl">تحدّي</text>
  <text x="256" y="352" text-anchor="middle" font-family="'Arial Black', 'Segoe UI Black', Arial, sans-serif" font-weight="900" font-size="150" fill="#06261b" opacity=".35" dy="5">40</text>
  <text x="256" y="352" text-anchor="middle" font-family="'Arial Black', 'Segoe UI Black', Arial, sans-serif" font-weight="900" font-size="150" fill="url(#gold)">40</text>
</svg>
`;
mkdirSync('icons', { recursive: true });
writeFileSync('icons/icon.svg', svg);
console.log('icons/icon.svg written');
