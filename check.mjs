#!/usr/bin/env node
// check.mjs <built dist dir>: opens every internal link, picture and #heading in the built site.
import fs from 'node:fs'; import path from 'node:path';
const dist = path.resolve(process.argv[2] || 'dist');
const files = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(path.join(d, e.name)) : [path.join(d, e.name)]));
const dec = (s) => { try { return decodeURIComponent(s); } catch { return s; } };
const ent = (s) => s.replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16))).replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(+d)).replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
const html = files(dist).filter((f) => f.endsWith('.html'));
const cache = new Map();
const target = (p) => { if (!cache.has(p)) { const f = path.join(dist, p); cache.set(p, !f.startsWith(dist) ? null : fs.existsSync(f) && fs.statSync(f).isFile() ? f : fs.existsSync(path.join(f, 'index.html')) ? path.join(f, 'index.html') : null); } return cache.get(p); };
const read = (f) => fs.readFileSync(f, 'utf8').replace(/<script[\s\S]*?<\/script>/g, '');
const ids = new Map(); const idsOf = (f) => { if (!ids.has(f)) ids.set(f, new Set([...read(f).matchAll(/\sid="([^"]*)"/g)].map((m) => ent(m[1])))); return ids.get(f); };
const broken = new Map(), heads = new Map(), unsafe = new Map(), remote = new Set(); let links = 0;
const add = (map, k, f) => map.set(k, (map.get(k) || new Set()).add(path.relative(dist, f)));
for (const f of html) {
  const here = '/' + path.relative(dist, f).split(path.sep).join('/').replace(/(^|\/)index\.html$/, '$1');
  for (const m of read(f).replace(/<(pre|code)\b[\s\S]*?<\/\1>/g, (c) => c.replace(/>[^<]+/g, '>')).matchAll(/\s(href|src)="([^"]*)"/g)) {
    const u = ent(m[2]).trim(); if (!u) { if (m[1] === 'src') add(broken, '(empty address)', f); continue; }
    if (/gitbook\.io|gitbook\.com|gitbook-x-prod/.test(u)) remote.add(u);
    const scheme = u.match(/^([a-z][a-z0-9+.-]*):/i);
    if (scheme) { if (!/^(https?|mailto|tel)$/i.test(scheme[1]) && !(scheme[1] === 'data' && m[1] === 'src')) add(unsafe, u.slice(0, 80), f); continue; }
    if (u.startsWith('//')) continue;
    links++;
    let to; try { to = new URL(u, 'http://x' + here); } catch { add(broken, u, f); continue; }
    const t = target(dec(to.pathname));
    if (!t) add(broken, dec(to.pathname), f);
    else if (to.hash.length > 1 && t.endsWith('.html') && !idsOf(t).has(dec(to.hash.slice(1)))) add(heads, dec(to.pathname + to.hash), f);
  }
}
console.log(`pages: ${html.length}  internal links/images checked: ${links}  broken: ${broken.size}  headings not found: ${heads.size}  still pointing at GitBook: ${remote.size}`);
const show = (word, map, n) => { for (const [u, from] of [...map].slice(0, n)) console.log(`  ${word} ${u}  (on ${[...from].slice(0, 3).join(', ')})`); if (map.size > n) console.log(`  … and ${map.size - n} more`); };
show('UNSAFE', unsafe, 20); show('BROKEN', broken, 40); show('NO SUCH HEADING', heads, 20);
for (const u of [...remote].slice(0, 15)) console.log(`  GITBOOK ${u.slice(0, 120)}`);
process.exit(broken.size || unsafe.size ? 1 : 0);
