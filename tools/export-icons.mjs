// Builds every app icon from app_logo.jpg (the logo the owner chose), with a headless Edge/Chrome screenshot.
// Usage: node tools/export-icons.mjs
import { execFileSync } from 'node:child_process';
import { existsSync, writeFileSync, rmSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { join } from 'node:path';

const root = fileURLToPath(new URL('..', import.meta.url));
const browser = [
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
].find(existsSync);
if (!browser) throw new Error('Edge or Chrome not found');

const logo = pathToFileURL(join(root, 'app_logo.jpg')).href;
// The logo is a rounded gold frame on black corners.
//  rounded: transparent corners that follow the frame (browser tab, Android)
//  square:  edge-to-edge, for iOS which rounds the icon itself and dislikes transparency
//  maskable: logo inside Android's safe zone on a matching dark background
const CROP = 2.2;   // % trimmed from each side, so the gold frame touches the edge
const img = (size) => `<img src="${logo}" style="position:absolute;width:${size * (1 + CROP * 2 / 100)}px;height:${size * (1 + CROP * 2 / 100)}px;left:${-size * CROP / 100}px;top:${-size * CROP / 100}px">`;
const styles = {
  rounded: (s) => `<div style="position:relative;width:${s}px;height:${s}px;border-radius:${s * 0.16}px;overflow:hidden">${img(s)}</div>`,
  square: (s) => `<div style="position:relative;width:${s}px;height:${s}px;overflow:hidden">${img(s)}</div>`,
  maskable: (s) => `<div style="width:${s}px;height:${s}px;background:#0c1a33;display:grid;place-items:center">
      <div style="position:relative;width:${s * 0.8}px;height:${s * 0.8}px;border-radius:${s * 0.8 * 0.16}px;overflow:hidden">${img(s * 0.8)}</div></div>`,
};
const targets = [
  ['icons/icon-512.png', 512, 'rounded'], ['icons/icon-192.png', 192, 'rounded'],
  ['icons/icon-maskable-512.png', 512, 'maskable'],
  ['apple-touch-icon.png', 180, 'square'],
  ['icons/favicon-32.png', 32, 'rounded'], ['icons/favicon-64.png', 64, 'rounded'],
];

for (const [out, size, kind] of targets) {
  const page = join(root, `tools/_render-${size}-${kind}.html`);
  writeFileSync(page, `<!doctype html><html><body style="margin:0;overflow:hidden;background:transparent">${styles[kind](size)}</body></html>`);
  execFileSync(browser, ['--headless=new', '--disable-gpu', '--hide-scrollbars', '--force-device-scale-factor=1',
    '--default-background-color=00000000', '--allow-file-access-from-files',
    `--window-size=${size},${size}`, `--screenshot=${join(root, out)}`, pathToFileURL(page).href], { stdio: 'ignore' });
  rmSync(page);
  console.log(out, size, kind);
}
