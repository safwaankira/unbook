import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const CLI = fileURLToPath(new URL('../unbook.mjs', import.meta.url));
const run = (...a) => new Promise((done) => { const p = spawn(process.execPath, [CLI, ...a]); let out = ''; p.stdout.on('data', (d) => (out += d)); p.stderr.on('data', (d) => (out += d)); p.on('close', (code) => done({ code, out })); });
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'unbook-'));
const lum = (c) => { const f = c.map((v) => ((v /= 255) <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)); return 0.2126 * f[0] + 0.7152 * f[1] + 0.0722 * f[2]; };
const contrast = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
const colour = (css, name) => css.match(new RegExp(`${name}: rgb\\((\\d+) (\\d+) (\\d+)\\)`)).slice(1).map(Number);

// A tiny stand-in for a GitBook site: the parts of its pages Unbook reads.
const HTML = `<html class="theme-bold"><head><link rel="icon" href="/icon.svg"/><style>
:root{--primary-original: 255 220 0;--tint-1: 255 255 255;--tint-12: 20 20 20;--header-background: 30 30 90;--header-link: 255 255 255}
.dark{--primary-original: 40 40 120;--tint-1: 24 24 24;--tint-12: 250 250 250;--header-background: 10 10 40;--header-link: 255 255 255}</style></head>
<body><header data-gb-header-content><a class="group headerlogo flex" href="/"><img class="block dark:hidden" alt="Logo" src="/light.svg"><img class="hidden dark:block" alt="Logo" src="/dark.svg"><div class="font-heading">Acme</div></a><a href="https://app.acme.xyz">Open app</a></header>
<div data-gb-page-cover><img src="/cover.svg"></div></body></html>`;
const SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"/>';
const PAGES = {
  '/llms.txt': '# Acme Docs\n\n- [Welcome](/readme.md): What Acme does.\n- [FAQ](/faq.md)\n',
  '/readme.md': '# Welcome\n\nWhat Acme does.\n\nHello.\n',
  '/v1.2.md': '# Notes\n\n```liquid\n{% assign a = 1 %}\nhi\n```\n', '/hidden.md': '# Hidden page\n\nNot in the menu. See [more](/deeper.md).\n', '/deeper.md': '# Deeper\n\n{% stepper %}\n{% step %}\n### Pick a **mode**\n\n{% hint style="warning" %}\nCareful.\n{% endhint %}\n{% endstep %}\n{% endstepper %}\n',
  '/faq.md': '# FAQ\n\nSee [this](/hidden.md), [old](/old-faq.md), [dotted](/v1.2.md), [app](/app) and [gone](/gone.md). [in](/inside)\n\n<details>\n\n<summary>Is it safe?</summary>\n\nRead the [welcome page](/readme.md).\n\n</details>\n',
};

test('a GitBook site keeps its logo, colours, header, cover and FAQs', async () => {
  const server = http.createServer((q, r) => {
    const p = q.url.split('?')[0];
    if (p === '/old-faq') { r.writeHead(307, { location: '/faq' }); return r.end(); }
    if (p === '/inside') { r.writeHead(302, { location: 'http://169.254.169.254/latest' }); return r.end(); }
    if (p === '/app') { r.writeHead(302, { location: 'https://app.acme.xyz/x' }); return r.end(); }
    if (['/faq', '/hidden', '/deeper', '/v1.2', '/deck.pdf'].includes(p)) { r.writeHead(200, { 'content-type': 'text/html' }); return r.end('<!doctype html>'); }
    const type = p.endsWith('.svg') ? 'image/svg+xml' : p === '/' ? 'text/html' : 'text/plain', body = p.endsWith('.svg') ? SVG : p === '/' ? HTML : PAGES[p];
    r.writeHead(body ? 200 : 404, { 'content-type': type }); r.end(body || '');
  });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  const out = path.join(tmp(), 'site');
  try {
    const { code, out: log } = await run(`http://127.0.0.1:${server.address().port}`, '--out', out);
    assert.equal(code, 0, log);
  } finally { server.close(); }
  const read = (f) => fs.readFileSync(path.join(out, f), 'utf8');
  assert.match(read('astro.config.mjs'), /logo-light\.svg/); assert.match(read('astro.config.mjs'), /logo-dark\.svg/);
  const brand = JSON.parse(read('src/brand.json'));
  assert.deepEqual(brand.headerLinks, [{ label: 'Open app', href: 'https://app.acme.xyz' }]);
  assert.ok(fs.existsSync(path.join(out, 'public', brand.homeCover)));
  const css = read('src/styles/custom.css'), [dark, light] = css.slice(css.indexOf('/* Your brand')).split(":root[data-theme='light']");
  assert.deepEqual(colour(light, '--ub-brand'), [255, 220, 0]); // the real brand colour stays as picked
  assert.deepEqual(colour(light, '--ub-head'), [30, 30, 90]);
  for (const t of [light, dark]) assert.ok(contrast(colour(t, '--sl-color-accent'), colour(t, '--sl-color-bg')) >= 4.5, 'link text must be readable');
  const faq = read('src/content/docs/faq.mdoc');
  assert.match(faq, /\{% expandable title="Is it safe\?" id="is-it-safe" %\}[\s\S]*\{% \/expandable %\}/); assert.doesNotMatch(faq, /<details>/);
  // pages hidden from the menu but linked, addresses GitBook forwards, and truly dead links
  assert.match(faq, /\[this\]\(\/hidden\/\), \[old\]\(\/faq\/\), \[dotted\]\(\/v12\/\), \[app\]\(https:\/\/app\.acme\.xyz\/x\) and \[gone\]\(\/gone\/\)/);
  for (const f of ['hidden', 'deeper']) assert.match(read(`src/content/docs/${f}.mdoc`), /^---\ntitle: ".*"\npagefind: false\n/);
  assert.match(read('src/content/docs/deeper.mdoc'), /\{% step title="Pick a mode" id="pick-a-mode" %\}\s+\{% aside type="caution" %\}[\s\S]*\{% \/aside %\}\s+\{% \/step %\}/);
  assert.doesNotMatch(read('astro.config.mjs'), /hidden|deeper/);
  assert.ok(JSON.parse(read('redirects.json')).pairs.some((x) => x.from === '/old-faq' && x.to === '/faq/'));
  assert.match(read('src/content/docs/v12.mdoc'), /```liquid \{% process=false %\}\n\{% assign a = 1 %\}\nhi\n```/); // template code stays code
  assert.ok(JSON.parse(read('redirects.json')).pairs.some((x) => x.from === '/v1.2' && x.to === '/v12/'));
  assert.doesNotMatch(faq + read('redirects.json') + read('public/vercel.json'), /169\.254/); // never follows a site into a private network
  assert.match(read('MIGRATION_REPORT.md'), /link to \/gone\/ — no such page \(nothing readable at that address on GitBook either\)/); assert.doesNotMatch(read('MIGRATION_REPORT.md'), /link to \/(hidden|deeper|old-faq)/);
});

test('--brand and --header colour a Git Sync folder, and bad colours stop early', async () => {
  const src = tmp(), out = path.join(tmp(), 'site');
  fs.writeFileSync(path.join(src, 'README.md'), '# Home\n\nHi.\n'); fs.writeFileSync(path.join(src, 'SUMMARY.md'), '# Table of contents\n\n* [Home](README.md)\n');
  const { code, out: log } = await run('--from', src, '--out', out, '--brand', '#8ee3b5', '--header', '#ffdd00');
  assert.equal(code, 0, log);
  const css = fs.readFileSync(path.join(out, 'src/styles/custom.css'), 'utf8');
  assert.deepEqual(colour(css, '--ub-brand'), [142, 227, 181]);
  assert.ok(contrast(colour(css, '--ub-head-ink'), colour(css, '--ub-head')) >= 4.5);
  const bad = await run('--from', src, '--out', path.join(src, 'x'), '--brand', 'green');
  assert.equal(bad.code, 1); assert.match(bad.out, /six-digit colour/); assert.ok(!fs.existsSync(path.join(src, 'x')));
});

test('an old Node version is named before any work starts', async () => {
  const src = tmp(), shim = path.join(src, 'old.mjs');
  fs.writeFileSync(shim, "Object.defineProperty(process, 'versions', { value: { ...process.versions, node: '22.23.1' } });");
  const p = spawn(process.execPath, ['--import', shim, CLI, 'https://docs.example.com', '--build', '--out', path.join(src, 'x')]); let out = ''; p.stderr.on('data', (d) => (out += d));
  assert.equal(await new Promise((ok) => p.on('close', ok)), 1);
  assert.match(out, /needs Node 22\.23\.4 or newer, and this is 22\.23\.1/); assert.ok(!fs.existsSync(path.join(src, 'x')));
});
