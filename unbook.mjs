#!/usr/bin/env node
// Unbook — migrate a public GitBook site to a self-hosted Starlight (Astro) docs site.
// Usage:
//   node unbook.mjs --url https://docs.example.xyz --out ./example-docs [--name "Example Docs"]
//   node unbook.mjs --from ./gitbook-export --out ./example-docs   (Git Sync repo / folder of .md + SUMMARY.md)
// No dependencies. Converting runs on Node 18+; building the site needs Node 22.23.4+ (Astro's own minimum). The output is a ready-to-build Astro + Starlight project.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import zlib from 'node:zlib';
import { spawn, spawnSync } from 'node:child_process';
import { convert, decode, unesc, stripTags, attr, q, safeHref, outsideCode, slugify } from './convert.mjs';
import { toMarkdown } from './template/llms.mjs';
import { load, text as get, setHome, pictureType, cleanSvg, RUNS } from './net.mjs';
import * as redir from './redirects.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));

// ---------- CLI ----------
const HELP = `Unbook — move a GitBook docs site to a self-hosted Starlight site you own.

Usage
  node unbook.mjs <gitbook docs url> [options]
  node unbook.mjs --from <git-sync folder with SUMMARY.md> [options]

Options
  --out <dir>          output folder (default: <host>-docs)
  --build              also install deps, build the static site and check every link
  --name <title>       site title (default: taken from the docs)
  --site <url>         final docs URL, e.g. https://docs.example.xyz (for the sitemap)
  --demo [note]        add an "unofficial preview" banner + noindex (for sales previews)
  --no-brand           don't copy the logo, favicon and accent colour from GitBook
  --brand <hex>        your brand colour, e.g. "#0f766e" (for --from, or to override GitBook's)
  --header <hex>       paint the header in this colour
  --no-video           keep GIFs as GIFs instead of re-encoding them to MP4
  --no-images          keep linking images on GitBook's CDN (fast dry run)
  --max-image-mb <n>   largest file to self-host (default 8)
  --gif-mb <n>         turn GIFs larger than this into MP4 (default 1)
  --force              replace what an earlier run left in the output folder
  --help               this text

Output: an Astro + Starlight project, MIGRATION_REPORT.md, and with --build a ready dist/ folder.
Exit code: 0 when all is well, 1 when nothing usable came out, 2 when the site was made but some pages or links need you.`;
const stop = (msg) => { console.error(msg); process.exit(1); };
const FLAGS = new Set(['build', 'no-brand', 'no-video', 'no-images', 'force', 'help']), VALUES = new Set(['out', 'name', 'site', 'from', 'url', 'brand', 'header', 'max-image-mb', 'gif-mb']);
const argv = process.argv.slice(2);
const args = {};
for (let i = 0; i < argv.length; i++) {
  const [a, joined] = argv[i].startsWith('--') && argv[i].includes('=') ? [argv[i].slice(0, argv[i].indexOf('=')), argv[i].slice(argv[i].indexOf('=') + 1)] : [argv[i]];
  const k = a.slice(2), nx = joined ?? argv[i + 1];
  if (!a.startsWith('--')) { if (args.url) stop(`I don't know what to do with "${a}". Run with --help to see the options.`); args.url = a; continue; }
  if (FLAGS.has(k)) args[k] = true;
  else if (VALUES.has(k)) { if (nx === undefined || (joined === undefined && nx.startsWith('--'))) stop(`--${k} needs a value.`); args[k] = nx; if (joined === undefined) i++; }
  else if (k === 'demo') { if (nx !== undefined && !nx.startsWith('--') && !/^(https?:\/\/|[\w-]+(\.[\w-]+)+(\/|$))/.test(nx)) { args.demo = nx; if (joined === undefined) i++; } else args.demo = true; }
  else stop(`Unknown option --${k}. Run with --help to see the options.`);
}
if (args.help || (!args.url && !args.from)) { console.log(HELP); process.exit(args.help ? 0 : 1); }
if (args.url && args.from) stop('Give either a docs address or --from, not both.');
if (args.url) {
  if (!/^https?:\/\//i.test(args.url) && /^[\w-]+(\.[\w-]+)+([:/]|$)/.test(args.url)) args.url = 'https://' + args.url;
  let u; try { u = new URL(args.url); } catch {}
  if (!u || !/^https?:$/.test(u.protocol)) stop(`"${args.url}" is not a web address. Example: https://docs.yourproject.xyz`);
  args.url = u.origin + u.pathname.replace(/\/+$/, '');
}
if (args.from && !(fs.existsSync(args.from) && fs.statSync(args.from).isDirectory())) stop(`There is no folder at ${args.from}`);
if (args.site) { try { args.site = new URL(/^https?:/i.test(args.site) ? args.site : 'https://' + args.site).href; } catch { stop(`--site: "${args.site}" is not a web address.`); } }
if (!args.out) args.out = args.url ? new URL(args.url).hostname.replace(/^docs\./, '').split('.')[0] + '-docs' : path.basename(path.resolve(args.from)) + '-docs';
const c = process.stdout.isTTY ? { b: (s) => `\x1b[1m${s}\x1b[0m`, g: (s) => `\x1b[32m${s}\x1b[0m`, y: (s) => `\x1b[33m${s}\x1b[0m`, d: (s) => `\x1b[2m${s}\x1b[0m` } : { b: (s) => s, g: (s) => s, y: (s) => s, d: (s) => s };
const step = (msg) => console.log(`${c.g('✓')} ${msg}`);
const hex = (v, name) => { const m = String(v).match(/^#?([0-9a-f]{6})$/i); if (!m) { console.error(`--${name} needs a six-digit colour, e.g. "#0f766e"`); process.exit(1); } return [0, 2, 4].map((i) => parseInt(m[1].slice(i, i + 2), 16)); };
const brandArg = args.brand && hex(args.brand, 'brand'), headerArg = args.header && hex(args.header, 'header');
// Building needs the Node version Astro asks for. Say so before any work, not after a long download.
const NEEDS = [22, 23, 4];
const nodeOk = (v) => { const n = v.split('.').map(Number); for (let i = 0; i < 3; i++) if (n[i] !== NEEDS[i]) return n[i] > NEEDS[i]; return true; };
if (args.build && !nodeOk(process.versions.node)) { console.error(`Building the site needs Node ${NEEDS.join('.')} or newer, and this is ${process.versions.node}. Update Node from https://nodejs.org, then run the same command again.`); process.exit(1); }
const OUT = path.resolve(args.out);
if (fs.existsSync(OUT)) {
  if (!fs.statSync(OUT).isDirectory()) stop(`${args.out} is a file, not a folder.`);
  const there = fs.readdirSync(OUT).filter((f) => f !== '.git' && f !== '.DS_Store');
  if (there.length && !args.force) stop(`The folder ${args.out} is not empty. Choose another with --out, or add --force to replace what an earlier run left there.`);
  if (there.length && !fs.existsSync(path.join(OUT, 'MIGRATION_REPORT.md'))) stop(`${args.out} was not made by Unbook, so --force won't touch it. Choose another folder with --out.`);
  for (const f of ['src/content', 'src/assets', 'public', 'dist', 'src/brand.json']) fs.rmSync(path.join(OUT, f), { recursive: true, force: true });
}
const madeOut = !fs.existsSync(OUT);
// One plain sentence instead of a stack trace, and no half-made folder left behind.
process.on('uncaughtException', (e) => { console.error(process.env.DEBUG ? e : e.message); if (madeOut && !report.pages) fs.rmSync(OUT, { recursive: true, force: true }); process.exit(1); });
const DOCS = path.join(OUT, 'src/content/docs');
const ASSETS = path.join(OUT, 'public/assets');
const report = { files: 0, pages: 0, images: 0, imageFailures: [], oversize: [], videos: [], warnings: [], missing: [], plain: [] };
const MAX_IMG = (Number(args['max-image-mb']) || 8) * 1048576;
const warn = (page, msg) => report.warnings.push(`${page}: ${msg}`);

// ---------- helpers ----------
async function pool(items, n, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (next < items.length) { const i = next++; out[i] = await fn(items[i], i); }
  }));
  return out;
}
const ensureDir = (d) => fs.mkdirSync(d, { recursive: true });

// slug for a page path like "getting-started/README" -> "getting-started"
function toSlug(p) {
  let s = p.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').replace(/\.md$/i, '');
  s = s.replace(/(^|\/)README$/i, '').replace(/(^|\/)index$/i, '');
  // match Astro/Starlight's own slugger so links, files and redirects agree (e.g. "g.a.m.e.-x" → "game-x")
  return s.replace(/\/+$/, '').split('/').map((seg) => seg.toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, '').replace(/\s+/g, '-')).filter(Boolean).join('/');
}

// ---------- discovery ----------
// Returns { title, tree: [{label, slug?, children:[]}], pages: [{slug, url|file, title}] }
function parseMdNav(md, base) {
  // Generic: headings become groups, nested list items become nested entries.
  const root = { children: [] };
  let group = root;
  const stack = [{ indent: -1, node: root }];
  for (const line of md.split('\n')) {
    const h = line.match(/^#{2,4}\s+(.*)$/);
    if (h) {
      group = { label: stripTags(h[1].replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')), children: [] };
      root.children.push(group);
      stack.length = 1; stack.push({ indent: -1, node: group });
      continue;
    }
    const li = line.match(/^(\s*)[*-]\s+\[([^\]]*)\]\(([^)\s]+)\)/);
    if (!li) continue;
    const indent = li[1].replace(/\t/g, '  ').length;
    const label = unesc(li[2].trim());
    const href = li[3];
    const node = { label, href, about: unesc((line.match(/\]\([^)\s]+\):\s+(.+)$/) || [])[1] || '').trim(), children: [] };
    while (stack.length > 1 && stack[stack.length - 1].indent >= indent) stack.pop();
    stack[stack.length - 1].node.children.push(node);
    stack.push({ indent, node });
  }
  return root.children;
}

const safeDecode = (s) => { try { return decodeURIComponent(s); } catch { return s; } };
function urlToRel(href, base) {
  let u;
  try { u = new URL(href, base); } catch { return null; }
  const b = new URL(base);
  if (u.host !== b.host) return null;
  let p = u.pathname; try { p = decodeURIComponent(p); } catch {}
  const bp = b.pathname.replace(/\/$/, '');
  if (bp && p !== bp && !p.startsWith(bp + '/')) return null;
  p = p.slice(bp.length).replace(/\.md$/i, '');
  return p.replace(/^\/+/, '');
}

// llms.txt / sitemap lists are often flat. If so, rebuild GitBook's hierarchy from URL paths:
// top-level path segment = sidebar group, deeper paths nest under their parent page.
function treeFromPaths(nav) {
  while (nav.length === 1 && nav[0].slug === undefined && !nav[0].external && nav[0].children.length) nav = nav[0].children; // llms.txt's own "Pages" heading
  const flat = [];
  const collect = (ns) => ns.forEach((n) => { if (n.slug !== undefined || n.external) flat.push({ ...n, children: [] }); collect(n.children); });
  collect(nav);
  const nested = nav.some((g) => g.children.some((c) => c.children.length)) || nav.filter((g) => g.label && !g.href).length > 2;
  if (nested || flat.length < 8) return hideSections(nav);
  const WORDS = new Set(['dev', 'app', 'how', 'new', 'old', 'use', 'get', 'set', 'run', 'pay', 'buy', 'map', 'faq-']); const titleCase = (seg) => (seg.replace(/-\d+$/, '').length <= 3 && !WORDS.has(seg.replace(/-\d+$/, '')) ? seg.replace(/-\d+$/, '').toUpperCase() : seg.replace(/-\d+$/, '').replace(/[-_]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()));
  const bySlug = new Map(flat.filter((n) => n.slug !== undefined).map((n) => [n.slug, n]));
  const groups = new Map(); const roots = [];
  for (const n of flat) {
    if (n.slug === '' || n.external) { roots.push(n); continue; }
    const parts = n.slug.split('/');
    let parent = null;
    for (let i = parts.length - 1; i > 0 && !parent; i--) parent = bySlug.get(parts.slice(0, i).join('/')) || null;
    if (parent && parent !== n) { parent.children.push(n); continue; }
    if (parts.length === 1) { roots.push(n); continue; }
    const g = parts[0];
    if (!groups.has(g)) { const grp = { label: brand.groupNames[g] || titleCase(g), segment: g, children: [] }; groups.set(g, grp); roots.push(grp); }
    groups.get(g).children.push(n);
  }
  // every page sits in one folder and GitBook shows no section name: neither do we
  const only = roots.filter((r) => r.segment);
  if (only.length === 1 && !brand.groupNames[only[0].segment] && roots.every((r) => r === only[0] || !r.children.length)) roots.splice(roots.indexOf(only[0]), 1, ...only[0].children);
  return hideSections(roots);
}
function hideSections(roots) {
  // GitBook can hide whole sections from its sidebar while the pages stay reachable. Its sidebar HTML links
  // every visible top-level section; a top-level section with no link there is hidden on GitBook, so leave it
  // out of ours too (its pages still build and redirect).
  const segOf = (n) => n.segment || (n.slug ? n.slug.split('/')[0] : null);
  const linkedSegs = new Set([...brand.sidebarPaths].map((p) => p.replace(/\.md$/, '').split('/')[0]).filter(Boolean));
  const ours = roots.filter((r) => segOf(r));
  const shown = ours.filter((r) => linkedSegs.has(segOf(r)));
  if (shown.length >= 2) {
    const hidden = ours.filter((r) => !linkedSegs.has(segOf(r)));
    if (hidden.length) {
      brand.hiddenGroups = hidden.map((r) => r.label);
      return roots.filter((r) => !hidden.includes(r));
    }
  }
  return roots;
}

let siteH1 = null;
async function discoverOnline(base) {
  const tries = ['llms.txt', 'sitemap.md'];
  let nav = null, src = null, why = '';
  const note = (e) => { why = e.message.replace(/^\S+: /, ''); return null; };
  for (const t of tries) {
    const txt = await get(new URL(t, base + '/').href).catch(note);
    if (txt && /\]\(/.test(txt)) { nav = parseMdNav(txt, base); src = t; siteH1 = (txt.match(/^#\s+(.+)$/m) || [])[1]; break; }
  }
  if (!nav || !nav.length) {
    const xml = await get(new URL('sitemap.xml', base + '/').href).catch(note);
    if (!xml || !/<loc>/.test(xml)) throw new Error(`Could not read ${base}${why ? ` (${why})` : ''}. Check that it opens in a private browser window and is a GitBook site. For a private one, export it with Git Sync and use --from.`);
    let locs = [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => decode(m[1]));
    // sitemap index → fetch children
    if (/<sitemapindex/.test(xml)) {
      const subs = await pool(locs, 4, (l) => get(l).catch(() => ''));
      locs = subs.flatMap((s) => [...s.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => decode(m[1])));
    }
    nav = locs.map((l) => ({ label: null, href: l, children: [] }));
    src = 'sitemap.xml';
  }
  // flatten to pages, keep tree
  const pages = new Map();
  const walk = (nodes) => nodes.forEach((n) => {
    if (n.href) {
      if (/\/llms\.txt$/.test(n.href)) { const r = urlToRel(n.href, base); n.segment = r ? r.split('/')[0] : undefined; delete n.href; walk(n.children); return; } // a section, not a page
      const rel = urlToRel(n.href, base);
      if (rel !== null) {
        n.slug = toSlug(rel);
        if (pages.has(n.slug) && pages.get(n.slug).url !== new URL(n.href, base).href.replace(/\.md$/i, '')) warn(n.slug || 'index', `${n.href} has the same new address as another page, so it was left out`);
        if (!pages.has(n.slug)) pages.set(n.slug, { slug: n.slug, url: new URL(n.href, base).href.replace(/\.md$/i, ''), title: n.label, about: n.about });
      } else if (/^https?:/i.test(n.href)) n.external = n.href; else warn('sidebar', `link to ${n.href.slice(0, 60)} left out`);
    }
    walk(n.children);
  });
  walk(nav);
  if (!pages.has('')) pages.set('', { slug: '', url: base, title: null });
  return { nav: treeFromPaths(nav), pages: [...pages.values()], src };
}

function discoverLocal(dir) {
  const summary = ['SUMMARY.md', 'summary.md'].map((f) => path.join(dir, f)).find((f) => fs.existsSync(f));
  let nav = [];
  if (summary) nav = parseMdNav(fs.readFileSync(summary, 'utf8'), 'file:///');
  const pages = new Map();
  const walk = (nodes) => nodes.forEach((n) => {
    if (n.href && /^[a-z][a-z0-9+.-]*:/i.test(n.href) && !/^https?:/i.test(n.href)) { warn('sidebar', `link to ${n.href.slice(0, 60)} left out`); delete n.href; }
    if (n.href && !/^https?:/i.test(n.href)) {
      n.slug = toSlug(n.href);
      pages.set(n.slug, { slug: n.slug, file: path.join(dir, safeDecode(n.href.split(/[?#]/)[0])), title: n.label });
    } else if (n.href) n.external = n.href;
    walk(n.children);
  });
  walk(nav);
  // pick up any .md files not in SUMMARY
  const all = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) =>
    e.name.startsWith('.') ? [] : e.isDirectory() ? all(path.join(d, e.name)) : e.name.endsWith('.md') ? [path.join(d, e.name)] : []);
  for (const f of all(dir)) {
    const rel = path.relative(dir, f);
    if (/^summary\.md$/i.test(rel)) continue;
    const slug = toSlug(rel);
    if (!pages.has(slug)) { pages.set(slug, { slug, file: f, title: null }); if (summary) warn(rel, 'not in SUMMARY.md — added but not in sidebar'); }
  }
  return { nav, pages: [...pages.values()], src: summary ? 'SUMMARY.md' : 'folder scan' };
}

// ---------- conversion (the text itself is converted in convert.mjs) ----------
const asWritten = new Map(); // our slug → the path GitBook's own link used ("v1.2" becomes "v12")
function linkFixer(ctx) {
  return (href) => {
    if (/^(#|mailto:|tel:)/i.test(href)) return href;
    if (/^broken:/.test(href)) return null;
    const gid = href.match(/^(?:https?:\/\/[^/]+)?(?:\/[^#]*?)?\/(pages|files)\/([A-Za-z0-9]{16,})/);
    if (gid && ctx.base) { ctx.gbIds.add(gid[1] + '/' + gid[2]); return `__GBID_${gid[1]}_${gid[2]}__`; }
    const at = href.indexOf('#'), h = at === -1 ? href : href.slice(0, at), hash = at === -1 ? '' : href.slice(at);
    const page = (rel) => { const slug = toSlug(rel.split('?')[0]); return '/' + (slug ? slug + '/' : '') + hash; };
    if (/^(https?:)?\/\//i.test(h) || (h.startsWith('/') && ctx.base)) {
      if (!ctx.base) return href;
      let u; try { u = new URL(h, ctx.base); } catch { return null; }
      if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
      const rel = urlToRel(u.href, ctx.base);
      if (rel === null) return href;
      if (/^llms(-full)?\.txt$/.test(rel)) return '/' + rel;
      if (/^sitemap[\w-]*\.xml$/.test(rel)) return '/sitemap-index.xml';
      if (toSlug(rel) !== rel) asWritten.set(toSlug(rel), rel);
      return page(rel);
    }
    if (ctx.file && /\.(?!mdx?$)[a-z0-9]{2,5}$/i.test(h.split('?')[0]) && !h.startsWith('/')) return localFile(h, ctx) || href; // a PDF or another file in the folder
    if (h.startsWith('/')) return page(h);
    const from = ctx.file ? path.posix.dirname(ctx.relFile) : ctx.slug === 'index' ? '' : ctx.slug; // relative to the page
    return page(path.posix.normalize(path.posix.join(from, safeDecode(h))).replace(/^(\.\.?\/)+|^\.$/g, ''));
  };
}
// A file in the Git Sync folder. Never one outside it, whatever the page asks for.
function findLocal(u, ctx) {
  const f = path.resolve(path.dirname(ctx.file), safeDecode(u.split(/[?#]/)[0]));
  try { const real = fs.realpathSync(f), root = fs.realpathSync(ctx.dir); if (real.startsWith(root + path.sep) && fs.statSync(real).isFile()) return real; warn(ctx.slug, `${u} is outside the folder, so it was not copied`); } catch { warn(ctx.slug, `file not found: ${u}`); }
  return null;
}
function localFile(u, ctx) {
  const f = findLocal(u, ctx); if (!f) return null;
  if (RUNS.test(f)) { warn(ctx.slug, `${u} not copied: a browser would run it as part of your site`); return null; }
  const name = crypto.createHash('sha1').update(f).digest('hex').slice(0, 8) + '-' + path.basename(f).replace(/[^\w.-]+/g, '_');
  fs.copyFileSync(f, path.join(ASSETS, name));
  return '/assets/' + name;
}

// GIFs are re-encoded to MP4 (10–50x smaller) when ffmpeg is available.
const HAS_FFMPEG = !args['no-video'] && spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0;
const GIF_MIN = (Number(args['gif-mb']) || 1) * 1048576;
const mediaCache = new Map();
let smallGifs = 0; // source key -> { local, video } (same image used on many pages)
async function gifToMp4(buf, name) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'unbook-'));
  const inF = path.join(tmp, 'in.gif'); const outF = path.join(ASSETS, name);
  fs.writeFileSync(inF, buf);
  const r = await new Promise((res) => {
    const p = spawn('ffmpeg', ['-y', '-loglevel', 'error', '-i', inF, '-movflags', 'faststart', '-pix_fmt', 'yuv420p',
      '-vf', 'scale=trunc(min(iw\\,1600)/2)*2:-2', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '28', '-an', outF]);
    p.on('close', (code) => res(code));
  });
  fs.rmSync(tmp, { recursive: true, force: true });
  return r === 0 && fs.existsSync(outF) ? fs.statSync(outF).size : null;
}
async function storeMedia(key, buf, ext, label) {
  if (mediaCache.has(key)) return mediaCache.get(key);
  const hash = crypto.createHash('sha1').update(key).digest('hex').slice(0, 10);
  let res = null;
  if (ext === '.gif' && HAS_FFMPEG && buf.length >= GIF_MIN) {
    const size = await gifToMp4(buf, hash + '.mp4');
    if (size !== null && size <= MAX_IMG) {
      report.videos.push({ from: buf.length, to: size }); res = { local: '/assets/' + hash + '.mp4', video: true };
    }
  }
  if (!res && ext === '.gif') smallGifs++;
  if (!res && buf.length > MAX_IMG) { report.oversize.push(`${(buf.length / 1048576).toFixed(1)} MB — ${label}`); res = null; }
  else if (!res) { fs.writeFileSync(path.join(ASSETS, hash + ext), buf); res = { local: '/assets/' + hash + ext, video: false }; }
  mediaCache.set(key, res);
  return res;
}

const HARD_MAX = Math.max(MAX_IMG, 100 * 1048576); // a big GIF may still become a small video
function pictureStore(ctx) {
  return async (u) => {
    let real = u; const key = (x) => x;
    try { const p = new URL(u, ctx.base || 'file:///'); real = p.pathname.includes('/~gitbook/image') && p.searchParams.get('url') ? p.searchParams.get('url') : p.href; } catch { return null; }
    const web = /^https?:/i.test(real);
    try {
      let got;
      if (mediaCache.has(key(real))) got = mediaCache.get(real);
      else {
        let buf = null;
        if (ctx.file && !/^(https?:)?\/\//i.test(u)) { const f = findLocal(u, ctx); if (!f) return null; buf = fs.readFileSync(f); }
        else if (!web) return null;
        else if (args['no-images']) return { src: real };
        else { const r = await load(real, { accept: 'image/*', seconds: 90, max: (t) => (/gif/.test(t) || /\.gif([?#]|$)/i.test(real) ? HARD_MAX : MAX_IMG) }); if (!r) { report.imageFailures.push(`${real} (not found)`); return { src: real }; } buf = r.buf; }
        const ext = pictureType(buf);
        if (!ext) { warn(ctx.slug, `${u.slice(0, 120)} is not a picture, so it was not copied`); return null; }
        const safe = ext === '.svg' ? cleanSvg(buf) : buf;
        if (!safe) { warn(ctx.slug, `${u.slice(0, 120)} is an SVG picture with a script or a piece of web page in it, so it was not copied`); return null; }
        got = await storeMedia(real, safe, ext, real);
      }
      if (!got) return web ? { src: real } : null;
      report.images++;
      return { src: got.local, video: got.video };
    } catch (e) {
      if (e.tooBig) report.oversize.push(`over ${args['max-image-mb'] || 8} MB — ${real}`); else report.imageFailures.push(`${real} (${e.message.replace(real + ': ', '')})`);
      return /private address|not a web address/.test(e.message) ? null : { src: real };
    }
  };
}

// {% include "…" %} in a Git Sync folder: put the reusable block in place
function withIncludes(md, file, ctx, depth = 0) {
  return md.replace(/\{%\s*include\s+"([^"\n]+)"\s*%\}/g, (m, u) => {
    if (depth > 4) return '';
    const f = findLocal(u, { ...ctx, file }); return f && /\.mdx?$/i.test(f) ? withIncludes(fs.readFileSync(f, 'utf8').replace(/^---\n[\s\S]*?\n---\n/, ''), f, ctx, depth + 1) : m;
  });
}

async function convertPage(page, ctx0) {
  const slug = page.slug || 'index', ctx = { ...ctx0, slug };
  let md;
  if (page.file) {
    if (!fs.existsSync(page.file)) { warn(slug, 'file listed in SUMMARY.md is missing'); report.missing.push(slug); return null; }
    ctx.file = page.file; ctx.relFile = path.relative(ctx0.dir, page.file).split(path.sep).join('/');
    md = withIncludes(fs.readFileSync(page.file, 'utf8').replace(/\r\n?/g, '\n'), page.file, ctx);
  } else {
    const html = (t) => !t || /^\s*<(!doctype|html)/i.test(t);
    let why = '';
    md = await get(page.url.replace(/\/$/, '') + '.md').catch((e) => { why = e.message.replace(/^.*?: /, ''); return null; });
    if (!page.hidden && html(md)) md = await get(page.url).catch((e) => { why = e.message.replace(/^.*?: /, ''); return null; });
    if (html(md)) { if (page.slug || why) { warn(slug, `could not be read${why ? ` (${why})` : ': the site gave no Markdown for it'}`); if (!page.hidden) report.missing.push(slug); } return null; }
    if (/The URL `[^`]*` does not exist|^#\s*Page not found/im.test(md.slice(0, 600))) { if (page.slug) warn(slug, 'GitBook returned its 404 page, so it was skipped'); return null; }
  }
  const r = await convert(md, { title: page.title || page.slug, abouts: ctx.abouts, warn: (m) => warn(slug, m), link: linkFixer(ctx), picture: pictureStore(ctx) });
  const target = path.join(DOCS, slug + '.mdoc');
  ensureDir(path.dirname(target));
  fs.writeFileSync(target, ['---', `title: "${q(r.title)}"`, ...(r.description ? [`description: "${q(r.description)}"`] : []), ...(page.hidden ? ['pagefind: false'] : []), '---', '', r.body].join('\n'));
  report.pages++;
  return { slug: page.slug, title: r.title };
}

// ---------- sidebar ----------
function buildSidebar(nav, written) {
  const ok = new Set(written.map((w) => w.slug));
  const titles = Object.fromEntries(written.map((w) => [w.slug, w.title]));
  const conv = (n, depth = 0) => {
    const kids = n.children.map((c) => conv(c, depth + 1)).filter(Boolean);
    const self = n.slug !== undefined && ok.has(n.slug) ? { label: n.label || titles[n.slug], link: '/' + (n.slug ? n.slug + '/' : '') } : n.external ? { label: n.label, link: n.external, attrs: { target: '_blank' } } : null;
    if (!kids.length) return self;
    return { label: n.label || (self && self.label) || 'Section', collapsed: true, items: self ? [{ ...self, label: 'Overview', ...(self.link.startsWith('/') ? { attrs: { 'data-parent': '' } } : {}) }, ...kids] : kids };
  };
  let side = nav.map((n) => conv(n, 0)).filter(Boolean);
  if (!side.length) side = written.filter((w) => w.slug).map((w) => ({ label: w.title, link: '/' + w.slug + '/' }));
  return side;
}

// ---------- project scaffold ----------
function writeProject(title, sidebar, sourceUrl) {
  const t = fs.readFileSync(path.join(HERE, 'template/astro.config.tmpl.mjs'), 'utf8')
    .replace('__TITLE__', () => JSON.stringify(title)).replace('__SITE__', JSON.stringify(args.site || (sourceUrl ? new URL(sourceUrl).origin : 'https://example.com'))).replace('__SIDEBAR__', () => JSON.stringify(sidebar, null, 2))
    .replace('__LOGO__', brand.logo ? JSON.stringify(brand.logo) : 'undefined').replace('__FAVICON__', JSON.stringify(brand.favicon || '/favicon.svg'))
    .replace('__HEAD__', args.demo ? JSON.stringify([{ tag: 'meta', attrs: { name: 'robots', content: 'noindex,nofollow' } }]) : '[]')
  ;
  fs.writeFileSync(path.join(OUT, 'astro.config.mjs'), t);
  for (const [f, to] of [['markdoc.config.mjs'], ['llms.mjs'], ['guard.mjs'], ['package.tmpl.json', 'package.json'], ['tsconfig.json'], ['README.md']]) {
    const src = path.join(HERE, 'template', f);
    if (fs.existsSync(src)) fs.writeFileSync(path.join(OUT, to || f), fs.readFileSync(src, 'utf8').replace(/__TITLE__/g, title));
  }
  if (!fs.existsSync(path.join(OUT, 'public/favicon.svg')) && !brand.favicon) fs.copyFileSync(path.join(HERE, 'template/favicon.svg'), path.join(OUT, 'public/favicon.svg'));
  ensureDir(path.join(OUT, 'src/components'));
  for (const f of fs.readdirSync(path.join(HERE, 'template/components'))) fs.copyFileSync(path.join(HERE, 'template/components', f), path.join(OUT, 'src/components', f));
  ensureDir(path.join(OUT, 'src'));
  fs.copyFileSync(path.join(HERE, 'template/content.config.ts'), path.join(OUT, 'src/content.config.ts'));
  ensureDir(path.join(OUT, 'src/styles'));
  let css = fs.readFileSync(path.join(HERE, 'template/custom.css'), 'utf8');
  fs.writeFileSync(path.join(OUT, 'src/brand.json'), JSON.stringify({ headerLinks: brand.links, homeCover: brand.cover }, null, 2) + '\n');
  const C = brand.colors || { light: { brand: [67, 56, 202], bg: [255, 255, 255], ink: [24, 24, 27] }, dark: { brand: [129, 140, 248], bg: [24, 24, 27], ink: [250, 250, 250] } };
  const vars = (t, h) => {
    const rgb = (c) => `rgb(${c.map(Math.round).join(' ')})`, mix = (a, b, k) => a.map((v, i) => v * (1 - k) + b[i] * k);
    const tint = (c, k) => mix(t.bg, c, k), accent = readable(readable(t.brand, t.bg, t.ink), tint(t.brand, 0.14), t.ink), quiet = readable(readable(mix(t.ink, t.bg, 0.4), t.bg, t.ink), tint(t.ink, 0.06), t.ink);
    const v = { '--ub-brand': t.brand, '--sl-color-accent': accent, '--sl-color-accent-high': accent, '--sl-color-accent-low': mix(t.bg, t.brand, 0.14), '--sl-color-bg': t.bg, '--sl-color-black': t.bg, '--sl-color-white': t.ink,
      '--sl-color-gray-1': mix(t.ink, t.bg, 0.08), '--sl-color-gray-2': mix(t.ink, t.bg, 0.16), '--sl-color-gray-3': quiet, '--sl-color-gray-4': mix(t.ink, t.bg, 0.55), '--sl-color-gray-5': mix(t.ink, t.bg, 0.8), '--sl-color-gray-6': mix(t.ink, t.bg, 0.92), '--sl-color-gray-7': mix(t.ink, t.bg, 0.96), '--sl-color-text-invert': t.bg };
    if (h) { v['--ub-head'] = h.bg; v['--ub-head-ink'] = readable(h.ink, h.bg, contrast([255, 255, 255], h.bg) > contrast([0, 0, 0], h.bg) ? [255, 255, 255] : [0, 0, 0]); }
    return Object.entries(v).map(([k, c]) => `  ${k}: ${rgb(c)};`).join('\n');
  };
  css += `\n/* ${brand.colors ? 'Your brand' : 'Brand it: change --ub-brand and --sl-color-accent'}. Dark, then light. */\n:root {\n${vars(C.dark, brand.header && brand.header.dark)}\n}\n:root[data-theme='light'] {\n${vars(C.light, brand.header && brand.header.light)}\n}\n`;
  fs.writeFileSync(path.join(OUT, 'src/styles/custom.css'), css);
}

// WCAG contrast of two [r, g, b] colours, and a colour moved towards `ink` until it reads as text (4.5:1) on `bg`.
const lumOf = (c) => { const f = c.map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }); return 0.2126 * f[0] + 0.7152 * f[1] + 0.0722 * f[2]; };
const contrast = (a, b) => { const [x, y] = [lumOf(a), lumOf(b)].sort((p, r) => r - p); return (x + 0.05) / (y + 0.05); };
function readable(c, bg, ink) { for (let k = 0; k <= 1; k += 0.02) { const m = c.map((v, i) => v * (1 - k) + ink[i] * k); if (contrast(m, bg) >= 4.6) return m; } return ink; }

const brand = { applied: [], favicon: null, logo: null, colors: null, header: null, links: [], cover: null, groupNames: {}, sidebarPaths: new Set() };
// Copy the logo, favicon and accent colour from the GitBook site itself (best effort).
function imgSize(buf) {
  if (buf.slice(1, 4).toString() === 'PNG') return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
  const svg = buf.slice(0, 2000).toString();
  const vb = svg.match(/viewBox="[\d.\-]+\s+[\d.\-]+\s+([\d.]+)\s+([\d.]+)"/);
  if (vb) return { w: +vb[1], h: +vb[2] };
  return null;
}
// Average lightness of a PNG's visible pixels (0–1), or null if it can't be read. Used to tell a
// white logo (GitBook shows those on a coloured header) from a dark one.
function pngLightness(buf) {
  try {
    if (buf.slice(1, 4).toString() !== 'PNG') return null;
    let o = 8, w, h, depth, type, inter, plte = null, trns = null; const idat = [];
    while (o < buf.length) {
      const len = buf.readUInt32BE(o), t = buf.slice(o + 4, o + 8).toString(), d = buf.slice(o + 8, o + 8 + len);
      if (t === 'IHDR') { w = d.readUInt32BE(0); h = d.readUInt32BE(4); depth = d[8]; type = d[9]; inter = d[12]; }
      if (t === 'PLTE') plte = d;
      if (t === 'tRNS') trns = d;
      if (t === 'IDAT') idat.push(d);
      if (t === 'IEND') break;
      o += 12 + len;
    }
    const ch = { 6: 4, 2: 3, 4: 2, 0: 1, 3: 1 }[type];
    if (!ch || inter || (type !== 3 && depth !== 8) || (type === 3 && !plte)) return null;
    const bpp = Math.max(1, (ch * depth) >> 3), stride = Math.ceil((w * ch * depth) / 8);
    const raw = zlib.inflateSync(Buffer.concat(idat)), px = Buffer.alloc(h * stride);
    for (let y = 0; y < h; y++) {
      const f = raw[y * (stride + 1)], row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
      for (let x = 0; x < stride; x++) {
        const a = x >= bpp ? px[y * stride + x - bpp] : 0, b = y ? px[(y - 1) * stride + x] : 0, c = x >= bpp && y ? px[(y - 1) * stride + x - bpp] : 0;
        let v = row[x];
        if (f === 1) v += a; else if (f === 2) v += b; else if (f === 3) v += (a + b) >> 1;
        else if (f === 4) { const p0 = a + b - c, pa = Math.abs(p0 - a), pb = Math.abs(p0 - b), pc = Math.abs(p0 - c); v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
        px[y * stride + x] = v & 255;
      }
    }
    const lum = (r, g, bl) => (0.2126 * r + 0.7152 * g + 0.0722 * bl) / 255;
    let sum = 0, n = 0;
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      let r, g, bl, al;
      if (type === 3) {
        const bit = x * depth, byte = px[y * stride + (bit >> 3)], idx = (byte >> (8 - depth - (bit & 7))) & ((1 << depth) - 1);
        r = plte[idx * 3]; g = plte[idx * 3 + 1]; bl = plte[idx * 3 + 2]; al = trns && idx < trns.length ? trns[idx] : 255;
      } else {
        const i = y * stride + x * ch;
        if (ch >= 3) { r = px[i]; g = px[i + 1]; bl = px[i + 2]; } else r = g = bl = px[i];
        al = ch === 4 ? px[i + 3] : ch === 2 ? px[i + 1] : 255;
      }
      if (al < 128) continue;
      sum += lum(r, g, bl); n++;
    }
    return n ? sum / n : null;
  } catch { return null; }
}
async function fetchBrand(baseUrl) {
  let html;
  try { html = await get(baseUrl, { accept: 'text/html' }); } catch { return; }
  if (!html) return;
  const unwrap = (u) => { try { const x = new URL(decode(u), baseUrl); return x.pathname.includes('/~gitbook/image') && x.searchParams.get('url') ? x.searchParams.get('url') : x.href; } catch { return null; } };
  const dl = async (u, name) => { try { const r = await load(u, { accept: 'image/*', seconds: 30 }); const ext = r && pictureType(r.buf); const safe = ext === '.svg' ? cleanSvg(r.buf) : ext && r.buf; return safe ? { buf: safe, file: name + ext } : null; } catch { return null; } };
  // sidebar section names, exactly as GitBook shows them (group header → first link under it)
  const bp = new URL(baseUrl).pathname.replace(/\/$/, '');
  const re = /class="[^"]*\btoc-group\b[^"]*"[^>]*>([\s\S]*?)(?:<span class="toc-group-chevron|<\/button>|<\/div>)|<a[^>]*href="([^"]+)"/g;
  const nameOf = (inner) => {
    const flex = inner.match(/<span class="[^"]*\bflex-1\b[^"]*">([\s\S]*?)<\/span>/);
    const txt = stripTags(flex ? flex[1] : inner).replace(/[\p{Extended_Pictographic}\u200d\ufe0f]/gu, '').trim();
    return txt || null;
  };
  let m, cur = null;
  while ((m = re.exec(html))) {
    if (m[1] !== undefined) { cur = nameOf(m[1]); continue; }
    if (m[2]) { try { const pp = new URL(decode(m[2]), baseUrl).pathname; if (pp.startsWith(bp + '/')) brand.sidebarPaths.add(pp.slice(bp.length + 1).replace(/\/$/, '')); } catch {} }
    if (!cur) continue;
    let pth; try { pth = new URL(decode(m[2]), baseUrl).pathname; } catch { continue; }
    if (!pth.startsWith(bp + '/')) continue;
    const seg = pth.slice(bp.length + 1).split('/')[0];
    if (seg && !brand.groupNames[seg]) brand.groupNames[seg] = cur;
    cur = null;
  }
  // logo (light + dark variants): the images inside the header's home link, or its emoji
  const home = (html.match(/<a class="[^"]*\bheaderlogo\b[^"]*"[^>]*>([\s\S]*?)<\/a>/) || [])[1] || '';
  const logos = [...home.matchAll(/<img\b[^>]*>/g)].map((x) => [x[0], (x[0].match(/class="([^"]*)"/) || [])[1] || '', (x[0].match(/\bsrc="([^"]+)"/) || [])[1]]).filter((x) => x[2]);
  const light = logos.find((m) => /\bblock dark:hidden\b/.test(m[1])) || logos[0];
  const dark = logos.find((m) => /\bhidden dark:block\b/.test(m[1]));
  const emoji = !light && stripTags((home.match(/font-emoji[^>]*>([^<]+)</) || [])[1] || '');
  if (emoji) { ensureDir(path.join(OUT, 'src/assets')); fs.writeFileSync(path.join(OUT, 'src/assets/logo.svg'), `<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 32 32"><text x="16" y="25" font-size="25" text-anchor="middle">${emoji.replace(/[<>&]/g, '')}</text></svg>\n`); brand.logo = { src: './src/assets/logo.svg', alt: '', replacesTitle: false }; brand.applied.push('logo'); }
  if (light) {
    const lg = await dl(unwrap(light[2]), 'logo-light');
    const dk = dark && dark[2] !== light[2] ? await dl(unwrap(dark[2]), 'logo-dark') : null;
    if (lg) {
      ensureDir(path.join(OUT, 'src/assets'));
      fs.writeFileSync(path.join(OUT, 'src/assets', lg.file), lg.buf);
      if (dk) fs.writeFileSync(path.join(OUT, 'src/assets', dk.file), dk.buf);
      const sz = imgSize(lg.buf);
      brand.lightLogoIsWhite = (pngLightness(lg.buf) ?? 0) > 0.82;
      brand.logo = { alt: '', light: './src/assets/' + lg.file, dark: './src/assets/' + (dk ? dk.file : lg.file), replacesTitle: !/font-heading/.test(home) };
      brand.applied.push('logo');
    }
  }
  // favicon
  const icon = (html.match(/<link rel="icon" href="([^"]+)"/) || [])[1];
  if (icon) { const f = await dl(new URL(decode(icon), baseUrl).href, 'favicon'); if (f) { fs.writeFileSync(path.join(OUT, 'public', f.file), f.buf); brand.favicon = '/' + f.file; brand.applied.push('favicon'); } }
  // colours: GitBook prints its scales light theme first, then dark. "original" is the colour the team picked.
  const scale = (n) => [...html.matchAll(new RegExp(`--${n}:\\s*(\\d+) (\\d+) (\\d+)`, 'g'))].map((m) => [+m[1], +m[2], +m[3]]);
  const br = scale('primary-original').length >= 2 ? scale('primary-original') : scale('primary-9'), bg = scale('tint-1'), ink = scale('tint-12');
  if (br.length >= 2 && bg.length >= 2 && ink.length >= 2) {
    brand.colors = { light: { brand: br[0], bg: bg[0], ink: ink[0] }, dark: { brand: br[1], bg: bg[1], ink: ink[1] } };
    brand.applied.push('colours');
  }
  // GitBook's "bold" theme paints the header in its own colour
  const hb = scale('header-background'), hl = scale('header-link');
  if (/<html[^>]*\btheme-bold\b/.test(html) && hb.length >= 2 && hl.length >= 2) { brand.header = { light: { bg: hb[0], ink: hl[0] }, dark: { bg: hb[1], ink: hl[1] } }; brand.applied.push('header colour'); }
  // links GitBook showed in the header
  const head = (html.match(/data-gb-header-content[\s\S]*?<\/header>/) || [''])[0].replace(/<a class="[^"]*\bheaderlogo\b[\s\S]*?<\/a>/, '');
  for (const a of head.matchAll(/<a\b[^>]*href="(https?:[^"]+)"[^>]*>([\s\S]*?)<\/a>/g)) { const label = stripTags(a[2]); if (label && label.length < 28 && !brand.links.some((l) => l.label === label)) brand.links.push({ label, href: decode(a[1]) }); }
  if (brand.links.length) brand.applied.push('header links');
  const cov = (html.match(/data-gb-page-cover[\s\S]*?<img[^>]*\bsrc="([^"]+)"/) || [])[1];
  if (cov) { const f = await dl(unwrap(cov), 'cover'); if (f) { ensureDir(ASSETS); fs.writeFileSync(path.join(ASSETS, f.file), f.buf); brand.cover = '/assets/' + f.file; brand.applied.push('cover image'); } }
}

// ---------- main ----------
const t0 = Date.now();
ensureDir(DOCS); ensureDir(ASSETS);
let disc, base = null, dir = null;
if (args.url) {
  base = args.url; setHome(base);
  if (!args['no-brand']) { await fetchBrand(base); if (brand.applied.length) step(`Copied ${brand.applied.join(', ')} from the GitBook site`); }
  disc = await discoverOnline(base);
} else {
  dir = path.resolve(args.from);
  disc = discoverLocal(dir);
}
if (brandArg) { const b = brandArg, n = brand.colors || { light: { bg: [255, 255, 255], ink: [28, 28, 32] }, dark: { bg: [27, 27, 31], ink: [252, 252, 253] } }; brand.colors = { light: { ...n.light, brand: b }, dark: { ...n.dark, brand: b } }; }
if (headerArg) { const h = headerArg, ink = contrast([255, 255, 255], h) >= 4.5 ? [255, 255, 255] : [20, 20, 24]; brand.header = { light: { bg: h, ink }, dark: { bg: h, ink } }; }
step(`Found ${c.b(disc.pages.length)} pages on ${base || dir} ${c.d(`(via ${disc.src})`)}`);
if (!disc.pages.length) throw new Error(`No Markdown pages found in ${args.from}`);
let siteTitle = args.name;
const gbIds = new Set();
const abouts = new Set(disc.pages.map((p) => stripTags(unesc(p.about || '')).replace(/[`*_]/g, '').trim()).filter(Boolean));
const written = (await pool(disc.pages, 6, async (p) => {
  try { return await convertPage(p, { base, dir, gbIds, abouts }); }
  catch (e) { warn(p.slug, e.message); return null; }
})).filter(Boolean);
if (!written.length) throw new Error(`None of the ${disc.pages.length} pages could be read as GitBook Markdown${report.warnings[0] ? ` (first problem: ${report.warnings[0]})` : ''}. Is ${base || args.from} a GitBook site?`);
// GitBook keeps pages out of its menu and llms.txt that other pages still link to, and it forwards old
// addresses. Follow every link we have no page for: convert the hidden page, or point at where GitBook forwards.
const encPath = (p) => p.split('/').map(encodeURIComponent).join('/');
const MAX_HIDDEN = 500;
const forwards = []; // { from, slug, to }: an address GitBook forwards, as linked and as our slug, and where it goes
const hiddenPages = [];
const known = new Map(written.map((w) => [w.slug, w]));
const adding = new Map();
const homeRel = base ? await load(base, { head: true, accept: 'text/html', tries: 2 }).then((r) => r && urlToRel(r.url, base), () => null) : null;
async function addHidden(rel) {
  const slug = toSlug(rel);
  if (known.has(slug)) return slug;
  if (homeRel !== null && homeRel !== undefined && slug === toSlug(homeRel)) return ''; // the docs root forwards here, so it is our home page
  if (!adding.has(slug) && adding.size >= MAX_HIDDEN) { warn(slug, `more than ${MAX_HIDDEN} pages hidden from the menu, this one was left out`); return null; }
  if (!adding.has(slug)) adding.set(slug, (async () => {
    const page = { slug, url: `${base}/${encPath(rel)}`, title: null, hidden: true };
    const w = await convertPage(page, { base, dir, gbIds, abouts }).catch((e) => { warn(slug, `could not be converted (${e.message})`); return null; });
    if (!w) return null;
    disc.pages.push(page); written.push(w); known.set(slug, w); hiddenPages.push(slug);
    return slug;
  })());
  return adding.get(slug);
}
const docFiles = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? docFiles(path.join(d, e.name)) : [path.join(d, e.name)]));
const LINK = /\]\((\/(?!\/)[^)#\s]*)(?:#[^)\s]*)?\)|\bhref="(\/(?!\/)[^"#]*)/g;
const linksIn = (f) => { const all = []; outsideCode(fs.readFileSync(f, 'utf8'), (t) => { all.push(...t.matchAll(LINK)); return t; }); return all; };
const linkSlug = (u) => { try { u = decodeURIComponent(u); } catch {} return u.replace(/^\/|\/$/g, ''); };
const gbMap = {}, asked = new Set();
async function resolveId(key) {
  const [kind, id] = key.split('/'), b = new URL(base);
  for (const u of new Set([`${b.origin}${b.pathname.replace(/\/$/, '')}/${kind}/${id}`, `${b.origin}/${kind}/${id}`])) {
    try {
      const r = await load(u, { max: kind === 'files' ? Math.max(MAX_IMG, 25 * 1048576) : 5 * 1048576, head: kind === 'pages', tries: 3 });
      if (!r) continue;
      if (kind === 'pages' && r.url !== u) { const rel = urlToRel(r.url, base), sl = rel === null ? null : await addHidden(rel); if (sl !== null) { gbMap[key] = '/' + (sl ? sl + '/' : ''); return; } }
      if (kind === 'files' && !/html|xml|svg|javascript|ecmascript|css/.test(r.type)) {
        const name = (safeDecode(path.posix.basename(new URL(r.url).pathname)) || id).replace(/[^\w.-]+/g, '_').slice(-80);
        if (RUNS.test(name)) continue;
        fs.writeFileSync(path.join(ASSETS, id.slice(0, 8) + '-' + name), r.buf); gbMap[key] = '/assets/' + id.slice(0, 8) + '-' + name; return;
      }
    } catch {}
  }
}
for (let round = 0; base && round < 6; round++) {
  const ids = [...gbIds].filter((k) => !asked.has(k)), dead = new Set();
  for (const f of docFiles(DOCS)) for (const m of linksIn(f)) { const t = linkSlug(m[1] || m[2]); if (t && !t.startsWith('assets/') && !known.has(t) && !asked.has(t)) dead.add(t); }
  if (!ids.length && !dead.size) break;
  [...ids, ...dead].forEach((x) => asked.add(x));
  await pool(ids, 4, resolveId);
  await pool([...dead], 4, async (t) => {
    try {
      const was = asWritten.get(t) || t, r = await load(`${base}/${encPath(was)}`, { head: true, accept: 'text/html', stay: new URL(base).origin, tries: 2 });
      if (!r) return;
      if (r.away) { if (/^https:\/\/[^/]*[a-z]([:/]|$)/i.test(r.away) && !/^https:\/\/([^/]*\.)?(localhost|local|internal)\b/i.test(r.away)) forwards.push({ from: was, slug: t, to: r.away }); return; } // forwarded to another site
      const rel = r.url ? urlToRel(r.url, base) : null;
      if (rel === null) return;
      const slug = await addHidden(rel);
      if (slug !== null && slug !== t) forwards.push({ from: was, slug: t, to: '/' + (slug ? slug + '/' : '') });
    } catch {}
  });
}
if (forwards.length) {
  const to = new Map(forwards.map((x) => [x.slug, x.to]));
  for (const f of docFiles(DOCS)) { const src = fs.readFileSync(f, 'utf8'); const out = outsideCode(src, (x) => x.replace(LINK, (m, a, b) => { const t = to.get(linkSlug(a || b)); return t ? m.replace(a || b, () => t) : m; })); if (out !== src) fs.writeFileSync(f, out); }
}
step(`Converted ${c.b(report.pages)} pages${hiddenPages.length ? ` (${hiddenPages.length} hidden from the menu but linked)` : ''}, self-hosted ${c.b(report.images)} images${report.videos.length ? `, turned ${c.b(report.videos.length)} GIFs into MP4` : ''}`);
if (!siteTitle) siteTitle = siteH1 || (written.find((w) => w.slug === '') || {}).title || (base ? new URL(base).host : 'Docs');
// post-pass: resolve GitBook object IDs (/pages/<id>, /files/<id>) left by the .md export
const titleIndex = Object.fromEntries(written.map((w) => [w.title.replace(/[`*_]/g, '').toLowerCase().trim(), w.slug]));
// GitBook's Markdown names attached files by an id that no longer opens. The page itself has the real address.
const fileLinks = new Map();
await pool(base ? written : [], 4, async (w) => {
  const f = path.join(DOCS, (w.slug || 'index') + '.mdoc'), ids = [...new Set([...fs.readFileSync(f, 'utf8').matchAll(/__GBID_files_([A-Za-z0-9]+)__/g)].map((m) => m[1]))].filter((id) => !gbMap[`files/${id}`]);
  if (!ids.length) return;
  const page = disc.pages.find((p) => p.slug === w.slug), html = page && await get(page.url, { accept: 'text/html' }).catch(() => null);
  const urls = [...new Set([...(html || '').matchAll(/<a\b[^>]*\bhref="([^"]*files\.gitbook\.io[^"]*)"/g)].map((m) => decode(m[1])))];
  if (urls.length !== ids.length) return; // can't tell which is which
  for (const [i, id] of ids.entries()) try {
    const name = safeDecode(safeDecode(new URL(urls[i]).pathname)).split('/').pop().replace(/[^\w.-]+/g, '_').slice(-80); if (RUNS.test(name)) continue;
    const r = await load(urls[i], { max: 25 * 1048576, tries: 3 }); if (!r) continue;
    fs.writeFileSync(path.join(ASSETS, id.slice(0, 8) + '-' + name), r.buf); fileLinks.set(id, '/assets/' + id.slice(0, 8) + '-' + name); report.files++;
  } catch {}
});
const slugSet = new Set(written.map((w) => w.slug));
const byTitle = (text) => {
  const norm = stripTags(text).replace(/[`*_]/g, '').toLowerCase().trim();
  if (titleIndex[norm] !== undefined || norm.length < 4) return titleIndex[norm];
  const k = norm.replace(/[^a-z0-9]+/g, '-'), hits = written.filter((w) => (w.slug.split('/').pop() || '').startsWith(k) || w.title.replace(/[`*_]/g, '').toLowerCase().startsWith(norm));
  return hits.length === 1 ? hits[0].slug : undefined;
};
const QATTRS = '((?:"(?:\\\\.|[^"\\\\])*"|[^"%])*)';
for (const f of docFiles(DOCS)) {
  const page = path.relative(DOCS, f).split(path.sep).join('/').replace(/\.mdoc$/, ''), src = fs.readFileSync(f, 'utf8');
  // GitBook's internal ids that are left: find the page by its name, or say so
  const place = (kind, id, text) => {
    if (gbMap[`${kind}/${id}`]) return gbMap[`${kind}/${id}`];
    const sl = kind === 'pages' ? byTitle(text) : undefined;
    if (sl !== undefined) return `/${sl ? sl + '/' : ''}`;
    if (kind === 'files' && fileLinks.has(id)) return fileLinks.get(id);
    warn(page, kind === 'pages' ? `link "${text}" points at a GitBook page that no longer exists; its text was kept` : `the file "${text}" could not be found: get it from GitBook, put it in public/assets and link it`);
    return null;
  };
  const out = outsideCode(src, (t) => t
    .replace(/\[((?:\\.|[^\]\\])*)\]\(__GBID_(pages|files)_([A-Za-z0-9]+)__(#[^)\s]*)?[^)]*\)/g, (m, text, kind, id, hash) => { const to = place(kind, id, text); return to ? `[${text}](${to}${hash || ''})` : text.replace(/^%/, '&#37;').replace(/\{$/, '&#123;') || ' '; })
    .replace(new RegExp(`\\{% doccard ${QATTRS}/?%\\}`, 'g'), (m) => {
      let title = (m.match(/title="((?:\\.|[^"\\])*)"/) || [])[1] || '';
      m = m.replace(/ href="__GBID_(pages|files)_([A-Za-z0-9]+)__"/, (_, kind, id) => { const to = place(kind, id, title.replace(/\\(.)/g, '$1')); return to ? ` href="${to}"` : ''; });
      const href = (m.match(/ href="(\/[^"#]*)/) || [])[1], w = href && known.get(linkSlug(href)); // a card named after a file gets the page's title
      return w && (/\.md$/i.test(title) || /^readme$/i.test(title) || title === href) ? m.replace(/title="(?:\\.|[^"\\])*"/, () => `title="${q(w.title)}"`) : m;
    }));
  if (out !== src) fs.writeFileSync(f, out);
  for (const m of linksIn(f)) { const t = linkSlug(m[1] || m[2]); if (t && !t.startsWith('assets/') && !slugSet.has(t)) warn(page, `link to /${t}/ — no such page${base ? ' (nothing readable at that address on GitBook either)' : ''}`); }
}
// Links to a heading: GitBook and Starlight name some headings differently ("Q&A" is q-and-a or qa).
// Give the heading the address the link uses, so old deep links keep working too.
const ALNUM = (t) => t.toLowerCase().replace(/^id-(?=\d)/, '').replace(/&/g, ' and ').normalize('NFKD').replace(/[^\p{L}\p{N}]+/gu, '').replace(/and/g, '');
const headings = new Map();
for (const w of written) {
  const f = path.join(DOCS, (w.slug || 'index') + '.mdoc'), list = [], seen = new Map();
  if (!fs.existsSync(f)) continue;
  let fence = null;
  fs.readFileSync(f, 'utf8').split('\n').forEach((l, n) => {
    const c = l.match(/^[ \t>]*(?:(?:[-*+]|\d+[.)])[ \t]+)*(`{3,}|~{3,})/); if (c) { if (!fence) fence = c[1]; else if (c[1][0] === fence[0] && c[1].length >= fence.length) fence = null; return; }
    if (fence) return;
    const step = l.match(/^\{% step .*\bid="([^"]*)"/), h = l.match(/^#{1,6}[ \t]+(.*?)(?:[ \t]*\{% id="([^"]*)" %\})?[ \t]*$/);
    if (step) list.push({ id: step[1], text: step[1], tag: true, n });
    const exp = l.match(/^\{% expandable title="((?:\\.|[^"\\])*)" %\}$/); if (exp) { const text = exp[1].replace(/\\(.)/g, '$1'), id = slugify(text); if (id) list.push({ id, text, tag: true, changed: true, n }); }
    if (!h) return;
    const text = unesc(stripTags(h[1].replace(/\[([^\]]*)\]\([^)]*\)/g, '$1'))).replace(/[`*]/g, ''); let id = h[2];
    if (!id) { const b = slugify(text), k = seen.get(b) || 0; seen.set(b, k + 1); id = k ? `${b}-${k}` : b; }
    list.push({ id, text, fixed: !!h[2], n });
  });
  const ids = new Set(list.filter((h) => !h.tag).map((h) => h.id));
  for (const h of list) if (h.tag) { let id = h.id, k = 1; while (ids.has(id)) id = `${h.id}-${k++}`; if (id !== h.id) { h.id = id; h.changed = true; } ids.add(id); } // two steps with one name get an address each
  headings.set(w.slug, { f, list });
}
for (const exact of [true, false]) for (const w of written) { // addresses that already fit are settled first
  const own = headings.get(w.slug); if (!own) continue;
  const swap = [];
  outsideCode(fs.readFileSync(own.f, 'utf8'), (t) => { for (const m of t.matchAll(/\]\((\/(?!\/)[^)#\s]*)?#([^)\s]+)\)|\bhref="(\/(?!\/)[^"#]*)?#([^"]+)"/g)) {
    const to = m[1] || m[3], hash = safeDecode(m[2] || m[4]), page = headings.get(to === undefined ? w.slug : linkSlug(to)); if (!page || !hash) continue;
    const same = page.list.find((h) => h.id === hash); if (same) same.fixed = true;
    if (same || exact || hash === '_top') continue;
    const want = ALNUM(hash), bare = want.replace(/^\d+/, ''), all = page.list.map((h) => [h, ALNUM(h.text)]), one = (test) => { const r = all.filter(test); return r.length === 1 ? r[0] : undefined; };
    // the same words; then without numbers; then the only heading that starts or ends with them
    const near = ([, t]) => t.length > 5 && (t.startsWith(bare) || bare.startsWith(t) || (bare.length > 11 && t.endsWith(bare)) || (bare.length > 11 && t.length > 11 && bare.endsWith(t)));
    const [hit] = (want && (all.find(([h, t]) => !h.fixed && t === want) || all.find(([, t]) => t === want || t === want.replace(/\d+$/, '')))) || (bare.length > 3 && (all.find(([, t]) => t.replace(/^\d+/, '') === bare) || one(near))) || [];
    if (hit && hit.fixed) swap.push([m[0], m[0].replace('#' + (m[2] || m[4]), '#' + hit.id)]);
    else if (hit) { hit.id = hash; hit.fixed = hit.changed = true; } else (page.dead ||= new Set()).add(`${w.slug || 'index'}: link to #${hash}${to === undefined ? '' : ` on ${to}`} — that page has no such heading, so the link opens the top of the page`);
  } return t; });
  if (swap.length) fs.writeFileSync(own.f, outsideCode(fs.readFileSync(own.f, 'utf8'), (t) => swap.reduce((x, [a, b]) => x.split(a).join(b), t)));
}
for (const { f, list, dead } of headings.values()) {
  for (const d of dead || []) report.warnings.push(d);
  if (!list.some((h) => h.changed)) continue;
  const lines = fs.readFileSync(f, 'utf8').split('\n');
  const used = new Set(list.filter((h) => !h.tag).map((h) => h.id));
  for (const h of list) if (h.changed && h.tag) { if (used.has(h.id)) continue; used.add(h.id); lines[h.n] = lines[h.n].replace(/( id="[^"]*")? %\}$/, ` id="${q(h.id)}" %}`); } else if (h.changed) lines[h.n] = `${lines[h.n].trimEnd()} {% id="${q(h.id)}" %}`;
  fs.writeFileSync(f, lines.join('\n'));
}
// Second lock: before anything is built, every tag outside code must be one of the theme's own.
const THEME = /^\/?(aside|tabs|tabitem|expandable|steplist|step|cardgrid|doccard|math|mathblock|video|id)\b/;
for (const w of written) {
  const f = path.join(DOCS, (w.slug || 'index') + '.mdoc'); if (!fs.existsSync(f)) continue;
  const src = fs.readFileSync(f, 'utf8'), head = (src.match(/^---\n[\s\S]*?\n---\n/) || [''])[0], out = head + outsideCode(src.slice(head.length), (t) => t.replace(/\{(?=%\s*([^\s=%]*))/g, (m, name) => (THEME.test(name) ? m : '{ ')));
  if (out !== src) { warn(w.slug || 'index', 'a template tag from the page was turned into text'); fs.writeFileSync(f, out); }
}
// no usable home page → generate one from the top-level sections
if (!slugSet.has('')) {
  const top = disc.nav.filter((n) => n.label);
  const cards = top.map((n) => {
    const first = (function find(x) { if (x.slug !== undefined && slugSet.has(x.slug)) return x.slug; for (const c of x.children) { const r = find(c); if (r !== null) return r; } return null; })(n);
    const kids = n.children.map((c) => c.label).filter(Boolean);
    const desc = kids.slice(0, 4).join(' · ') + (kids.length > 4 ? ` · +${kids.length - 4} more` : '');
    return first !== null ? `{% doccard title="${q(n.label)}" href="/${first ? first + '/' : ''}"${desc ? ` description="${q(desc)}"` : ''} /%}` : '';
  }).filter(Boolean);
  const t = siteTitle || args.name || 'Documentation';
  fs.writeFileSync(path.join(DOCS, 'index.mdoc'), `---\ntitle: "${q(t)}"\ntemplate: splash\nhero:\n  tagline: "Everything you need to use and build on ${q(t.replace(/\s*(docs?|documentation|whitepaper|wiki|gitbook|guides?)$/i, ''))}."\n---\n\n{% cardgrid %}\n${cards.join('\n')}\n{% /cardgrid %}\n`);
  written.push({ slug: '', title: t });
  report.warnings.push('index: GitBook had no root page — generated a landing page from the sidebar sections');
}
if (args.demo) {
  const who = siteTitle.replace(/\s*(docs?|documentation|whitepaper|wiki|gitbook|guides?)$/i, '');
  const note = `Unofficial preview, not affiliated with ${who}.${typeof args.demo === 'string' ? ' ' + args.demo : ''}`;
  for (const f of docFiles(DOCS)) {
    const src = fs.readFileSync(f, 'utf8');
    fs.writeFileSync(f, src.replace(/^---\n/, `---\nbanner:\n  content: "${q(note)}"\n`));
  }
}
const sidebar = buildSidebar(disc.nav, written);
writeProject(siteTitle, sidebar, base);
// ---------- redirects: keep every old GitBook URL working ----------
// GitBook often serves docs under a path (docs.x.fi/moonwell/...); the new site lives at the root.
// One wildcard rule per host format covers every page, and redirects.json lists each old → new pair
// so the build step can prove they all land on a real page.
const redirects = { basePath: '', pairs: [] };
if (base) {
  const bp = new URL(base).pathname.replace(/\/+$/, '');
  redirects.basePath = bp;
  for (const w of written) {
    const pg = disc.pages.find((p) => p.slug === w.slug);
    const oldPath = pg && pg.url ? new URL(pg.url).pathname.replace(/\/+$/, '') || '/' : (bp + (w.slug ? '/' + w.slug : '')) || '/';
    redirects.pairs.push({ from: oldPath, to: '/' + (w.slug ? w.slug + '/' : '') });
  }
  for (const x of forwards) redirects.pairs.push({ from: `${bp}/${encPath(x.from)}`, to: x.to }); // addresses GitBook itself forwarded
  const made = redir.plan(bp, redirects.pairs, written.map((w) => '/' + (w.slug ? w.slug + '/' : '')));
  redirects.rules = made.rules; report.warnings.push(...made.warnings.map((w) => 'redirects: ' + w));
  const f = redir.files(made.rules), vj = { trailingSlash: true, ...(f.vercel.length ? { redirects: f.vercel } : {}) };
  if (f.netlify) fs.writeFileSync(path.join(OUT, 'public/_redirects'), f.netlify);
  fs.writeFileSync(path.join(OUT, 'public/vercel.json'), JSON.stringify(vj, null, 2) + '\n');
  fs.writeFileSync(path.join(OUT, 'vercel.json'), JSON.stringify({ outputDirectory: 'dist', ...vj }, null, 2) + '\n');
  fs.writeFileSync(path.join(OUT, 'redirects.json'), JSON.stringify(redirects, null, 2) + '\n');
  const renamed = made.rules.filter((x) => !x.wild && x.from !== redir.enc(bp)).length;
  step(`Mapped ${c.b(redirects.pairs.length)} old GitBook URLs${bp ? ` (${bp}/* → /*)` : ''}${renamed ? `, ${renamed} with a rule of their own` : ''} for Vercel, Netlify and Cloudflare`);
}
const rep = [
  `# Migration report — ${siteTitle}`, '',
  `Source: ${base || dir} (pages discovered via ${disc.src})`,
  `Pages converted: ${report.pages} / ${disc.pages.length}`,
  `Images self-hosted: ${report.images}${report.imageFailures.length ? ` (${report.imageFailures.length} failed — still linked remotely)` : ''}`,
  ...(report.videos.length ? [`GIFs re-encoded to MP4: ${report.videos.length} (${(report.videos.reduce((a, v) => a + v.from, 0) / 1048576).toFixed(0)} MB → ${(report.videos.reduce((a, v) => a + v.to, 0) / 1048576).toFixed(1)} MB)`] : []),
  ...(smallGifs ? [`Small GIFs kept as GIFs (under ${GIF_MIN / 1048576} MB, --gif-mb to change): ${smallGifs}`] : []),
  ...(brand.hiddenGroups && brand.hiddenGroups.length ? [`Sections hidden from the sidebar (GitBook hides them too; pages still built): ${brand.hiddenGroups.join(', ')}`] : []),
  ...(hiddenPages.length ? [`Pages hidden from GitBook's menu that other pages link to (converted, kept out of the menu, search and llms.txt): ${hiddenPages.map((h) => '/' + h).join(', ')}`] : []),
  ...(brand.applied.length ? [`Branding copied from GitBook: ${brand.applied.join(', ')}`] : []),
  `Time: ${((Date.now() - t0) / 1000).toFixed(1)}s`, '',
  '## Needs a human look', '',
  ...(report.warnings.length ? report.warnings.map((w) => `- ${w}`) : ['- Nothing flagged.']),
  ...(report.oversize.length ? ['', `## Oversized media left on GitBook's CDN (> ${MAX_IMG / 1048576} MB)`, '', 'Re-encode these as MP4/WebM (10–50x smaller) and drop them in public/assets — otherwise they still depend on GitBook.', '', ...report.oversize.map((u) => `- ${u}`)] : []),
  ...(report.imageFailures.length ? ['', '## Images not downloaded', '', ...report.imageFailures.map((u) => `- ${u}`)] : []),
].join('\n');
fs.writeFileSync(path.join(OUT, 'MIGRATION_REPORT.md'), rep + '\n');
const flagged = report.warnings.length + report.oversize.length + report.imageFailures.length;
step(`Wrote ${c.b(path.relative(process.cwd(), OUT) || '.')} in ${((Date.now() - t0) / 1000).toFixed(1)}s ${flagged ? c.y(`(${flagged} items to review in MIGRATION_REPORT.md)`) : c.d('(nothing flagged)')}`);
if (report.missing.length) { console.log(c.y(`! ${report.missing.length} page${report.missing.length > 1 ? 's' : ''} could not be read: ${report.missing.slice(0, 5).join(', ')}${report.missing.length > 5 ? ' …' : ''}. Run it again in a few minutes.`)); process.exitCode = 2; }

// ---------- optional: install, build, check ----------
if (args.build) {
  const run = (cmd, a, opts = {}) => new Promise((res) => { const p = spawn(cmd, a, { cwd: OUT, stdio: opts.quiet ? ['ignore', 'pipe', 'pipe'] : 'inherit', shell: process.platform === 'win32' }); let out = ''; if (opts.quiet) { p.stdout.on('data', (d) => (out += d)); p.stderr.on('data', (d) => (out += d)); } p.on('close', (code) => res({ code, out })); });
  if (!fs.existsSync(path.join(OUT, 'node_modules'))) {
    const local = path.join(HERE, 'template/node_modules');
    if (fs.existsSync(local)) fs.symlinkSync(local, path.join(OUT, 'node_modules'), 'dir');
    else { const r = await run('npm', ['install', '--no-audit', '--no-fund', '--loglevel=error'], { quiet: true }); if (r.code) { console.error(r.out); process.exit(1); } }
  }
  step('Dependencies ready');
  const tb = Date.now();
  let b;
  for (let n = 0; ; n++) {
    b = await run('npx', ['astro', 'build'], { quiet: true });
    if (!b.code || n >= 20) break;
    // One page Astro can't read should not cost you the other hundred: show that page as plain text and say so.
    const bad = (b.out.match(/src\/content\/docs\/([^\s*]+)\.mdoc\**\s+contains invalid/) || b.out.match(/src\/content\/docs\/([^\s*]+)\.mdoc:\d+:\d+/) || b.out.match(/error rendering \/(\S*?)\/?: /) || [])[1], f = bad !== undefined && path.join(DOCS, (bad || 'index') + '.mdoc');
    if (!f || !fs.existsSync(f)) break;
    const src = fs.readFileSync(f, 'utf8'), head = (src.match(/^---\n[\s\S]*?\n---\n/) || ['---\ntitle: "Untitled"\n---\n'])[0], simple = toMarkdown(src.slice(head.length), (u) => u).replace(/\{(?=%)/g, '{ ');
    const body = simple === src.slice(head.length) ? `\n\`\`\`\`\`\`text {% process=false %}\n${simple.trim()}\n\`\`\`\`\`\`\n` : simple;
    if (body === src.slice(head.length)) break;
    fs.writeFileSync(f, head + body); report.plain.push(bad || 'index');
  }
  if (report.plain.length) { const list = [...new Set(report.plain)]; fs.appendFileSync(path.join(OUT, 'MIGRATION_REPORT.md'), `\n## Pages shown as plain text\n\nAstro could not build these with their formatting, so check them by hand:\n\n${list.map((x) => `- ${x}`).join('\n')}\n`); step(c.y(`${list.length} page${list.length > 1 ? 's' : ''} shown as plain text (listed in MIGRATION_REPORT.md)`)); }
  if (b.code) { console.error(b.out.split('\n').filter((l) => /error|invalid|Location|mdoc|- /i.test(l)).join('\n')); console.error('Build failed — see above.'); process.exit(1); }
  step(`Built the static site in ${((Date.now() - tb) / 1000).toFixed(1)}s ${c.d('(dist/)')}`);
  const llmsTxt = fs.readFileSync(path.join(OUT, 'dist/llms.txt'), 'utf8');
  const llmsLinks = [...llmsTxt.matchAll(/^- \[.*?\]\((\S+?\.md)\)/gm)].map((m) => decodeURIComponent(new URL(m[1], 'https://x').pathname));
  const llmsOk = llmsLinks.filter((p) => fs.existsSync(path.join(OUT, 'dist', p))).length;
  step(`llms.txt for AI agents: ${llmsOk}/${llmsLinks.length} pages available as Markdown`);
  const ck = await run('node', [path.join(HERE, 'check.mjs'), 'dist'], { quiet: true });
  let bad = 0;
  if (redirects.pairs.length) {
    // follow the rules the way a browser would, then make sure each one ends on a real built page
    const missing = redirects.pairs.filter(({ from }) => { const t = redir.follow(redirects.rules, from); return t === null || (!/^https?:/i.test(t) && !fs.existsSync(path.join(OUT, 'dist', safeDecode(t), 'index.html'))); });
    bad += missing.length;
    step(`Old URLs: ${redirects.pairs.length - missing.length}/${redirects.pairs.length} end on a built page${missing.length ? c.y(`. Not: ${missing.slice(0, 5).map((m) => m.from).join(', ')}`) : ''}`);
  }
  const [sum, ...rows] = ck.out.trim().split('\n'), listed = rows.filter((l) => /^  (BROKEN|UNSAFE|NO SUCH HEADING|…)/.test(l));
  step(`Link check: ${sum}`);
  listed.slice(0, 12).forEach((l) => console.log(c.y(l)));
  if (listed.length) fs.appendFileSync(path.join(OUT, 'MIGRATION_REPORT.md'), `\n## Link check\n\n${listed.map((l) => `- ${l.trim()}`).join('\n')}\n`);
  if (bad || ck.code || report.plain.length) process.exitCode = 2;
  console.log(`\n${c.b('Next')}: preview with ${c.b(`cd ${path.relative(process.cwd(), OUT)} && npx astro preview`)}, then deploy dist/ to Vercel, Netlify or Cloudflare Pages.`);
} else {
  console.log(`\n${c.b('Next')}: ${c.b(`cd ${path.relative(process.cwd(), OUT)} && npm install && npm run build`)}, or rerun with --build.${nodeOk(process.versions.node) ? '' : ` Building needs Node ${NEEDS.join('.')} or newer (this is ${process.versions.node}).`}`);
}
