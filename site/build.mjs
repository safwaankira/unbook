// Rebuilds docs/index.html, the Unbook page (GitHub Pages serves /docs).
// The "after" side is real output: this runs Unbook on site/sample and inlines the page it builds.
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url)), ROOT = path.dirname(HERE);
const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'unbook-page-')), 'site'), dist = path.join(out, 'dist');
execFileSync(process.execPath, [path.join(ROOT, 'unbook.mjs'), '--from', path.join(HERE, 'sample'), '--name', 'Harbor Docs', '--brand', '#ffcf33', '--header', '#ffcf33', '--out', out, '--build'], { stdio: 'inherit' });

const b64 = (f) => fs.readFileSync(f).toString('base64');
const inter = fs.readdirSync(path.join(dist, '_astro')).find((f) => /^inter-latin-wght-normal.*woff2$/.test(f));
if (!inter) throw new Error('The sample site has no Inter font file: did the theme change its font?');
let html = fs.readFileSync(path.join(dist, 'index.html'), 'utf8')
  .replace(/<script[\s\S]*?<\/script>/g, '')
  .replace(/<link [^>]*>/g, (l) => (/rel="stylesheet"/.test(l) && !/print/.test(l) ? `<style>${fs.readFileSync(path.join(dist, l.match(/href="\/([^"]+)/)[1]), 'utf8')}</style>` : ''))
  .replace(/<meta (?!charset|name="viewport)[^>]*>/g, '')
  .replace(/@font-face\s*\{[^}]*\}/g, '')
  .replace('data-theme="dark"', 'data-theme="light"').replace('style="display: none"', '')
  .replace('</head>', () => `<style>@font-face{font-family:"Inter Variable";src:url(data:font/woff2;base64,${b64(path.join(dist, '_astro', inter))}) format("woff2");font-weight:100 900}html,body{overflow:hidden}</style></head>`);
const page = fs.readFileSync(path.join(HERE, 'page.html'), 'utf8').replace('%ARCHIVO%', b64(path.join(HERE, 'archivo.woff2'))).replace('%SAMPLE%', Buffer.from(html).toString('base64'));
fs.mkdirSync(path.join(ROOT, 'docs'), { recursive: true });
fs.writeFileSync(path.join(ROOT, 'docs/index.html'), page); fs.writeFileSync(path.join(ROOT, 'docs/.nojekyll'), '');
console.log(`docs/index.html, ${Math.round(page.length / 1024)} KB`);
