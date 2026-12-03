// Exports icons/icon.svg to the PNG sizes the app uses, with a headless Edge/Chrome screenshot.
// Usage: node tools/make-icon.mjs && node tools/export-icons.mjs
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

const svgUrl = pathToFileURL(join(root, 'icons/icon.svg')).href;
const targets = [['icons/icon-512.png', 512], ['icons/icon-192.png', 192], ['apple-touch-icon.png', 180], ['icons/favicon-32.png', 32]];

for (const [out, size] of targets) {
  const page = join(root, `tools/_render-${size}.html`);
  writeFileSync(page, `<!doctype html><html><body style="margin:0;overflow:hidden"><img src="${svgUrl}" width="${size}" height="${size}" style="display:block"></body></html>`);
  execFileSync(browser, ['--headless=new', '--disable-gpu', '--hide-scrollbars', '--force-device-scale-factor=1',
    `--window-size=${size},${size}`, `--screenshot=${join(root, out)}`, pathToFileURL(page).href], { stdio: 'ignore' });
  rmSync(page);
  console.log(out, size);
}
