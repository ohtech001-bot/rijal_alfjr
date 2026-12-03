// Generates icons/icon.svg (app logo): a group of young men in kufi caps, seen from behind,
// facing a mosque at dawn (الفجر). PNG sizes are exported with tools/export-icons.mjs.
import { writeFileSync, mkdirSync } from 'node:fs';

const f = (n) => +n.toFixed(1);

// one person seen from behind: shoulders + head + white kufi cap, gold rim light
function person(cx, top, s) {
  const r = 27 * s, hy = top + r;                    // head centre
  const sh = top + 2 * r + 4 * s;                    // shoulder line
  const w = 66 * s;                                  // half shoulder width
  const body = `M${f(cx - w)} 520 C${f(cx - w)} ${f(sh + 34 * s)} ${f(cx - w * 0.82)} ${f(sh)} ${f(cx - 16 * s)} ${f(sh - 6 * s)}
    L${f(cx + 16 * s)} ${f(sh - 6 * s)} C${f(cx + w * 0.82)} ${f(sh)} ${f(cx + w)} ${f(sh + 34 * s)} ${f(cx + w)} 520 Z`;
  const neck = `<rect x="${f(cx - 11 * s)}" y="${f(hy + r * 0.5)}" width="${f(22 * s)}" height="${f(r)}" />`;
  const cap = `M${f(cx - r * 1.0)} ${f(hy - r * 0.32)} A${f(r * 1.0)} ${f(r * 1.0)} 0 0 1 ${f(cx + r * 1.0)} ${f(hy - r * 0.32)} Z`;
  return `<g>
    <path d="${body}" fill="url(#cloth)" stroke="#e6a92e" stroke-opacity=".55" stroke-width="${f(2.2 * s)}"/>
    <g fill="#04160e">${neck}</g>
    <circle cx="${cx}" cy="${f(hy)}" r="${f(r)}" fill="#04160e" stroke="#e6a92e" stroke-opacity=".55" stroke-width="${f(2 * s)}"/>
    <path d="${cap}" fill="#f7f3e8"/>
    <path d="M${f(cx - r * 1.0)} ${f(hy - r * 0.32)} L${f(cx + r * 1.0)} ${f(hy - r * 0.32)}" stroke="#d8cfb8" stroke-width="${f(3 * s)}"/>
  </g>`;
}

const mosque = `
  <g fill="url(#stone)" stroke="#f0c25a" stroke-width="2.5" stroke-linejoin="round">
    <!-- minarets -->
    <path d="M128 372 V214 h24 V372 Z"/><path d="M122 214 h36 l-18 -46 Z"/><rect x="122" y="250" width="36" height="9" rx="3"/>
    <path d="M360 372 V214 h24 V372 Z"/><path d="M354 214 h36 l-18 -46 Z"/><rect x="354" y="250" width="36" height="9" rx="3"/>
    <!-- side domes -->
    <path d="M170 300 Q170 262 200 254 Q230 262 230 300 Z"/>
    <path d="M282 300 Q282 262 312 254 Q342 262 342 300 Z"/>
    <!-- main dome -->
    <path d="M200 292 C196 236 228 206 256 196 C284 206 316 236 312 292 Z"/>
    <!-- hall -->
    <rect x="162" y="290" width="188" height="82" rx="3"/>
  </g>
  <!-- finial crescent -->
  <path d="M256 196 V172" stroke="#f0c25a" stroke-width="3"/>
  <path d="M262 162 a10 10 0 1 1 -8 -12 a7.5 7.5 0 1 0 8 12 Z" fill="#f4b73f"/>
  <!-- lit door and windows -->
  <g fill="#ffd77a">
    <path d="M240 372 V338 Q240 318 256 314 Q272 318 272 338 V372 Z"/>
    <path d="M190 350 V322 Q190 312 199 309 Q208 312 208 322 V350 Z"/>
    <path d="M304 350 V322 Q304 312 313 309 Q322 312 322 322 V350 Z"/>
    <rect x="135" y="270" width="10" height="20" rx="5"/><rect x="367" y="270" width="10" height="20" rx="5"/>
  </g>`;

const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" width="512" height="512">
  <defs>
    <linearGradient id="sky" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#062a22"/>
      <stop offset=".34" stop-color="#0b4a35"/>
      <stop offset=".56" stop-color="#2f6e45"/>
      <stop offset=".67" stop-color="#f0b84c"/>
      <stop offset=".73" stop-color="#fbe3a0"/>
    </linearGradient>
    <radialGradient id="sun" cx="256" cy="372" r="190" gradientUnits="userSpaceOnUse">
      <stop offset="0" stop-color="#fff1c2" stop-opacity=".95"/>
      <stop offset=".45" stop-color="#f4b73f" stop-opacity=".45"/>
      <stop offset="1" stop-color="#f4b73f" stop-opacity="0"/>
    </radialGradient>
    <linearGradient id="stone" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#0d5a40"/><stop offset="1" stop-color="#073626"/>
    </linearGradient>
    <linearGradient id="ground" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#0a3f2d"/><stop offset="1" stop-color="#04190f"/>
    </linearGradient>
    <linearGradient id="cloth" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#0a2a1d"/><stop offset="1" stop-color="#031109"/>
    </linearGradient>
  </defs>
  <rect width="512" height="512" fill="url(#sky)"/>
  <rect width="512" height="512" fill="url(#sun)"/>
  <!-- stars + crescent moon -->
  <g fill="#fff7dd">
    <circle cx="70" cy="70" r="2.4"/><circle cx="118" cy="112" r="1.8"/><circle cx="446" cy="58" r="2.2"/>
    <circle cx="372" cy="150" r="1.6"/><circle cx="200" cy="52" r="1.6"/><circle cx="318" cy="84" r="1.8"/>
  </g>
  <path d="M432 128 a30 30 0 1 1 -22 -40 a23 23 0 1 0 22 40 Z" fill="#f4b73f"/>
  ${mosque}
  <rect x="0" y="370" width="512" height="142" fill="url(#ground)"/>
  <path d="M0 371 H512" stroke="#f0c25a" stroke-opacity=".6" stroke-width="2"/>
  <!-- the young men, back row first -->
  ${person(66, 384, 0.86)}
  ${person(446, 384, 0.86)}
  ${person(160, 372, 0.98)}
  ${person(352, 372, 0.98)}
  ${person(256, 362, 1.08)}
</svg>
`;

mkdirSync(new URL('../icons/', import.meta.url), { recursive: true });
writeFileSync(new URL('../icons/icon.svg', import.meta.url), svg);
console.log('icons/icon.svg written');
