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
  --help               this text

Output: an Astro + Starlight project, MIGRATION_REPORT.md, and with --build a ready dist/ folder.`;
const argv = process.argv.slice(2);
const args = {};
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a.startsWith('--')) { const nx = argv[i + 1]; if (nx !== undefined && !nx.startsWith('--')) { args[a.slice(2)] = nx; i++; } else args[a.slice(2)] = true; }
  else if (!args.url && /^https?:\/\//.test(a)) args.url = a;
}
if (args.help || (!args.url && !args.from)) { console.log(HELP); process.exit(args.help ? 0 : 1); }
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
const DOCS = path.join(OUT, 'src/content/docs');
const ASSETS = path.join(OUT, 'public/assets');
const report = { pages: 0, images: 0, imageFailures: [], oversize: [], videos: [], warnings: [] };
const MAX_IMG = (Number(args['max-image-mb']) || 8) * 1048576;
const warn = (page, msg) => report.warnings.push(`${page}: ${msg}`);

// ---------- helpers ----------
const UA = { 'user-agent': 'unbook/0.3', accept: 'text/markdown, text/plain, */*' };
async function get(url, { binary = false, tries = 3 } = {}) {
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url, { headers: UA, redirect: 'follow' });
      if (r.status === 404) return null;
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return binary ? { buf: Buffer.from(await r.arrayBuffer()), type: r.headers.get('content-type') || '' } : await r.text();
    } catch (e) {
      if (i === tries - 1) throw new Error(`${url}: ${e.message}`);
      await new Promise((s) => setTimeout(s, 800 * (i + 1)));
    }
  }
}
async function pool(items, n, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (next < items.length) { const i = next++; out[i] = await fn(items[i], i); }
  }));
  return out;
}
const decode = (s) => s.replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16))).replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(+d)).replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&#x27;/g, "'").replace(/&nbsp;/g, ' ');
const unesc = (s) => String(s ?? '').replace(/\\([\\`*_{}\[\]()#+\-.!&|<>~])/g, '$1');
const stripTags = (s) => decode(s.replace(/<br\s*\/?>/gi, ' ').replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim();
const attr = (tag, name) => { const m = tag.match(new RegExp(`${name}\\s*=\\s*"([^"]*)"`)); return m ? decode(m[1]) : null; };
const q = (s) => String(s ?? '').replace(/\\/g, '\\\\').replace(/"/g, '\\"');
const ensureDir = (d) => fs.mkdirSync(d, { recursive: true });

// slug for a page path like "getting-started/README" -> "getting-started"
function toSlug(p) {
  let s = p.replace(/^\/+|\/+$/g, '').replace(/\.md$/i, '');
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

function urlToRel(href, base) {
  let u;
  try { u = new URL(href, base); } catch { return null; }
  const b = new URL(base);
  if (u.host !== b.host) return null;
  let p = decodeURIComponent(u.pathname);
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
  let nav = null, src = null;
  for (const t of tries) {
    const txt = await get(new URL(t, base + '/').href).catch(() => null);
    if (txt && /\]\(/.test(txt)) { nav = parseMdNav(txt, base); src = t; siteH1 = (txt.match(/^#\s+(.+)$/m) || [])[1]; break; }
  }
  if (!nav || !nav.length) {
    const xml = await get(new URL('sitemap.xml', base + '/').href).catch(() => null);
    if (!xml) throw new Error('Could not find llms.txt, sitemap.md or sitemap.xml — is this a public GitBook site?');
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
      } else n.external = n.href;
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
    if (n.href && !/^https?:/.test(n.href)) {
      n.slug = toSlug(n.href);
      pages.set(n.slug, { slug: n.slug, file: path.join(dir, decodeURIComponent(n.href)), title: n.label });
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

// ---------- conversion ----------
const HINT = { info: 'note', warning: 'caution', danger: 'danger', success: 'tip' };

function convertHtml(md, ctx) {
  // <figure><img ...><figcaption>..</figcaption></figure>
  md = md.replace(/<figure>([\s\S]*?)<\/figure>/gi, (_, inner) => {
    const img = inner.match(/<img[^>]*>/i);
    const cap = inner.match(/<figcaption>([\s\S]*?)<\/figcaption>/i);
    if (!img) return stripTags(inner);
    const src = (attr(img[0], 'src') || '').replace(/\(/g, '%28').replace(/\)/g, '%29'); const alt = attr(img[0], 'alt') || (cap ? stripTags(cap[1]) : '');
    return `\n![${alt.replace(/[[\]]/g, '')}](${src})${cap && stripTags(cap[1]) ? `\n\n*${stripTags(cap[1])}*` : ''}\n`;
  });
  // card tables
  md = md.replace(/<table[^>]*data-view="cards"[^>]*>([\s\S]*?)<\/table>/gi, (_, inner) => {
    const rows = [...inner.matchAll(/<tr>([\s\S]*?)<\/tr>/gi)].map((m) => m[1]).filter((r) => /<td/i.test(r));
    const cards = rows.map((r) => {
      const cells = [...r.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)].map((m) => m[1]);
      const link = r.match(/<a[^>]*href="([^"]+)"/i);
      const texts = cells.map(stripTags).filter((t) => t && !/^\s*$/.test(t) && !/^[\w./-]+\.md$/i.test(t));
      if (!texts.length && !link) return '';
      const title = texts[0] || (link ? stripTags(link[0]) || 'Open' : '');
      const desc = texts.slice(1).join(' — ');
      if (link) return `{% linkcard title="${q(title)}" href="${q(link[1])}"${desc ? ` description="${q(desc)}"` : ''} /%}`;
      return `{% card title="${q(title)}" %}\n${desc}\n{% /card %}`;
    });
    return cards.filter(Boolean).length ? `\n{% cardgrid %}\n${cards.filter(Boolean).join('\n')}\n{% /cardgrid %}\n` : '';
  });
  // other tables → markdown tables
  md = md.replace(/<table[^>]*>([\s\S]*?)<\/table>/gi, (_, inner) => {
    const rows = [...inner.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)].map((m) =>
      [...m[1].matchAll(/<t[hd][^>]*>([\s\S]*?)<\/t[hd]>/gi)].map((c) => stripTags(c[1].replace(/<\/p>\s*<p[^>]*>/gi, '<br>')
        .replace(/<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi, (_, h, t) => `[${/^\s*<code>[\s\S]*<\/code>\s*$/.test(t) ? '`' + stripTags(t) + '`' : stripTags(t)}](${decode(h)})`)
        .replace(/<\/code>\s*(<br\s*\/?>)?\s*<code>/gi, (_, br) => (br ? '</code>, <code>' : '</code> <code>'))
        .replace(/<code>([\s\S]*?)<\/code>/gi, '`$1`').replace(/<(strong|b)>([\s\S]*?)<\/\1>/gi, '**$2**').replace(/(\S)\s*<br\s*\/?>\s*(?=\S)/gi, '$1 · ')).replace(/\|/g, '\\|')));
    if (!rows.length) return '';
    const w = Math.max(...rows.map((r) => r.length));
    const pad = (r) => [...r, ...Array(w - r.length).fill('')];
    return `\n| ${pad(rows[0]).join(' | ')} |\n|${' --- |'.repeat(w)}\n${rows.slice(1).map((r) => `| ${pad(r).join(' | ')} |`).join('\n')}\n`;
  });
  // details/summary → a question that opens
  md = md.replace(/<details>\s*<summary>([\s\S]*?)<\/summary>([\s\S]*?)<\/details>/gi,
    (_, s, body) => `\n{% expandable title="${q(stripTags(s))}" %}\n${body.trim()}\n{% /expandable %}\n`);
  // standalone images
  md = md.replace(/<img[^>]*>/gi, (t) => `![${(attr(t, 'alt') || '').replace(/[[\]]/g, '')}](${(attr(t, 'src') || '').replace(/\(/g, '%28').replace(/\)/g, '%29')})`);
  // anchors
  md = md.replace(/<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi, (_, h, t) => `[${stripTags(t)}](${decode(h)})`);
  // inline formatting
  md = md.replace(/<(strong|b)>([\s\S]*?)<\/\1>/gi, '**$2**').replace(/<(em|i)>([\s\S]*?)<\/\1>/gi, '*$2*')
    .replace(/<code>([\s\S]*?)<\/code>/gi, '`$1`').replace(/<mark[^>]*>([\s\S]*?)<\/mark>/gi, '$1')
    .replace(/<br\s*\/?>/gi, '  \n').replace(/<\/?(p|div|span|sup|sub|u|picture|source)[^>]*>/gi, '');
  // anything left that looks like an HTML tag outside code → warn (Markdoc shows it as text)
  const left = md.replace(/```[\s\S]*?```|`[^`\n]*`/g, '').match(/<\/?[a-z][a-z0-9-]*(\s[^>]*)?>/gi);
  if (left) warn(ctx.slug, `left as text: ${[...new Set(left.map((t) => t.split(/[\s>]/)[0] + '>'))].join(' ')}`);
  return md;
}

function convertBlocks(md, ctx) {
  // GitBook's export sometimes puts a closing tag in the table's last row: | {% endtab %} |   |
  md = md.replace(/^\|\s*(\{%\s*end\w+\s*%\})[\s|]*$/gm, '\n$1\n');
  // code blocks with titles
  md = md.replace(/\{%\s*code([^%]*)%\}\s*\n(```+)([^\n]*)\n([\s\S]*?)\n\2\s*\n?\{%\s*endcode\s*%\}/g, (_, a, fence, lang, body) => {
    const title = (a.match(/title="([^"]*)"/) || [])[1];
    return `${fence}${lang.trim() || 'text'}${title ? ` {% title="${q(title)}" %}` : ''}\n${body}\n${fence}`;
  });
  // hints
  md = md.replace(/\{%\s*hint\b([^%]*)%\}/g, (_, a) => { const st = (a.match(/style=["'](\w+)["']/) || [])[1]; return `{% aside type="${HINT[st] || 'note'}" %}`; })
    .replace(/\{%\s*hint\s*%\}/g, '{% aside type="note" %}').replace(/\{%\s*endhint\s*%\}/g, '{% /aside %}');
  // tabs
  md = md.replace(/\{%\s*tabs\s*%\}/g, '{% tabs %}').replace(/\{%\s*endtabs\s*%\}/g, '{% /tabs %}')
    .replace(/\{%\s*tab\s+title="([^"]*)"\s*%\}/g, (_, t) => `{% tabitem label="${q(t)}" %}`).replace(/\{%\s*endtab\s*%\}/g, '{% /tabitem %}');
  // content-ref
  md = md.replace(/\{%\s*content-ref\s+url="([^"]*)"\s*%\}([\s\S]*?)\{%\s*endcontent-ref\s*%\}/g, (_, url, inner) => {
    const l = inner.match(/\[([^\]]*)\]\(([^)]*)\)/);
    return `{% linkcard title="${q(l ? l[1] : url)}" href="${q(url)}" /%}`;
  });
  // embeds
  md = md.replace(/\{%\s*embed\s+[^%]*?url="([^"]*)"[^%]*%\}(?:([\s\S]*?)\{%\s*endembed\s*%\})?/g, (_, url, cap) => {
    url = url.replace(/^<|>$/g, ''); if (cap) cap = cap.replace(/\[([^\]]*)\]\(<?[^)>]*>?\)/g, '$1');
    const yt = url.match(/(?:youtube\.com\/watch\?v=|youtu\.be\/)([\w-]{6,})/);
    const label = (cap && cap.trim()) || (yt ? 'Watch the video' : new URL(url, 'https://x').host);
    return `{% linkcard title="${q(label)}" href="${q(url)}" description="${q(url)}" /%}`;
  });
  // integration blocks with a URL (GitHub code blocks, Figma, etc.) → link card
  md = md.replace(/\{%\s*@([\w/-]+)[^%]*?url="([^"]*)"[^%]*%\}(?:[\s\S]*?\{%\s*end@[\w/-]+\s*%\})?/g, (_, kind, url) => {
    let host = url; try { host = new URL(url).host; } catch {}
    return `{% linkcard title="${q(/github/.test(kind) ? 'View the code on GitHub' : 'Open on ' + host)}" href="${q(url)}" description="${q(url)}" /%}`;
  });
  // files
  md = md.replace(/\{%\s*file\s+src="([^"]*)"\s*%\}(?:([\s\S]*?)\{%\s*endfile\s*%\})?/g,
    (_, src, cap) => `📎 [${(cap && cap.trim()) || path.basename(src.split('?')[0])}](${src})`);
  // stepper → numbered steps that can hold anything (notes, tabs, code)
  md = md.replace(/\{%\s*stepper\s*%\}([\s\S]*?)\{%\s*endstepper\s*%\}/g, (_, inner) => {
    const steps = [...inner.matchAll(/\{%\s*step\s*%\}([\s\S]*?)\{%\s*endstep\s*%\}/g)].map((m) => m[1].trim());
    return `{% steplist %}\n${steps.map((s) => {
      const [, title, body] = s.match(/^#{1,6}[ \t]+(.+)\n?([\s\S]*)$/) || [null, null, s];
      return `\n{% step${title ? ` title="${q(stripTags(title).replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/[*_`]/g, '').trim())}"` : ''} %}\n\n${body.trim()}\n\n{% /step %}\n`;
    }).join('')}\n{% /steplist %}`;
  });
  // changelog updates
  md = md.replace(/\{%\s*updates[^%]*%\}|\{%\s*endupdates\s*%\}|\{%\s*endupdate\s*%\}/g, '')
    .replace(/\{%\s*update\s+date="([^"]*)"\s*%\}/g, '## $1');
  // OpenAPI blocks
  md = md.replace(/\{%\s*(swagger|openapi)[^%]*src="([^"]*)"[^%]*%\}[\s\S]*?\{%\s*end(swagger|openapi)\s*%\}/g, (_, k, src) => {
    warn(ctx.slug, 'OpenAPI block converted to a link (render with starlight-openapi if needed)');
    return `{% aside type="note" title="API reference" %}\nSpec: [${src}](${src})\n{% /aside %}`;
  });
  // layout-only wrappers
  md = md.replace(/\{%\s*(end)?columns?[^%]*%\}/g, '');
  // reusable content we can't resolve
  md = md.replace(/\{%\s*include\s+"([^"]*)"\s*%\}/g, (_, p) => { warn(ctx.slug, `reusable block ${p} not resolved`); return ''; });
  // anything else GitBook-ish: strip opening/closing, keep content
  const known = /^(\/?(aside|expandable|tabs|tabitem|linkcard|card|cardgrid|steps|steplist|step|badge|linkbutton|icon|filetree)\b|title=)/;
  md = md.replace(/\{%\s*([^%]*?)\s*\/?%\}/g, (m, inner) => {
    if (known.test(inner.trim())) return m;
    warn(ctx.slug, `unknown GitBook block "{% ${inner.split(/\s/)[0]} %}" stripped`);
    return '';
  });
  return md;
}

const asWritten = new Map(); // our slug → the path GitBook's own link used ("v1.2" becomes "v12")
function rewriteLinks(md, ctx) {
  const fix = (href) => {
    href = href.replace(/^<|>$/g, '');
    if (!href || /^(#|mailto:|tel:)/.test(href)) return href;
    if (/^broken:/.test(href)) { warn(ctx.slug, 'link GitBook already marks as broken removed'); return '#'; }
    if (/^internal:/.test(href)) { warn(ctx.slug, `GitBook-internal link ${href} removed`); return '#'; }
    const gid = href.match(/^(?:https?:\/\/[^/]+)?(?:\/[^#]*?)?\/(pages|files)\/([A-Za-z0-9]{16,})/);
    if (gid) { ctx.gbIds.add(gid[1] + '/' + gid[2]); return `__GBID_${gid[1]}_${gid[2]}__`; }
    const [h, hash] = href.split('#');
    if (/^https?:/.test(h) || (h.startsWith('/') && ctx.base)) {
      if (!ctx.base) return href;
      const rel = urlToRel(new URL(h, ctx.base).href, ctx.base);
      if (rel === null) return href;
      if (toSlug(rel) !== rel) asWritten.set(toSlug(rel), rel);
      return '/' + (toSlug(rel) ? toSlug(rel) + '/' : '') + (hash ? '#' + hash : '');
    }
    if (/\.(png|jpe?g|gif|svg|webp|pdf|zip|mp4)$/i.test(h)) return href;
    if (h.startsWith('/')) return '/' + (toSlug(h) ? toSlug(h) + '/' : '') + (hash ? '#' + hash : '');
    // relative page link (.md / README)
    const dir = path.posix.dirname(ctx.slug + '/x');
    const fromDir = ctx.isIndex ? ctx.slug : path.posix.dirname(ctx.slug) === '.' ? '' : path.posix.dirname(ctx.slug);
    const target = toSlug(path.posix.normalize(path.posix.join(ctx.file ? path.posix.dirname(ctx.relFile) : fromDir, h)));
    return '/' + (target && target !== '.' ? target + '/' : '') + (hash ? '#' + hash : '');
  };
  md = md.replace(/(!?)\[((?:\\.|[^\]\\])*)\]\((<[^>]+>|[^)\s]+)(\s+"[^"]*")?\)/g, (m, bang, t, h, title) => (bang ? m : `[${t}](${fix(h)}${title || ''})`));
  md = md.replace(/(linkcard[^%]*href=")([^"]+)"/g, (_, a, h) => `${a}${fix(h)}"`);
  return md;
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

async function localizeImages(md, ctx) {
  const urls = new Set();
  md.replace(/!\[[^\]]*\]\(([^)\s]+)\)/g, (_, u) => urls.add(u));
  for (const u of urls) {
    let real = u;
    try {
      const parsed = new URL(u, ctx.base || 'file:///');
      if (parsed.pathname.includes('/~gitbook/image') && parsed.searchParams.get('url')) real = parsed.searchParams.get('url');
      else real = parsed.href;
    } catch { continue; }
    let got = null;
    try {
      if (ctx.file && !/^https?:/.test(u)) {
        const f = path.resolve(path.dirname(ctx.file), decodeURIComponent(u));
        if (fs.existsSync(f)) got = await storeMedia(f, fs.readFileSync(f), path.extname(f).toLowerCase(), u);
      } else if (!args['no-images'] && /^https?:/.test(real)) {
        if (mediaCache.has(real)) got = mediaCache.get(real);
        else {
          const r = await get(real, { binary: true });
          if (r) {
            const ext = (path.extname(decodeURIComponent(new URL(real).pathname)).split('?')[0] || '.' + (r.type.split('/')[1] || 'png').split(/[+;]/)[0]).toLowerCase();
            got = await storeMedia(real, r.buf, /gif/.test(r.type) ? '.gif' : ext, real);
          }
        }
      }
    } catch (e) { report.imageFailures.push(real); }
    if (got && got.video) {
      report.images++;
      // a GIF alone on its line becomes a video block; inline ones still get the video file
      md = md.replace(new RegExp(`^([ \\t]*)!\\[([^\\]]*)\\]\\(${u.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\)[ \\t]*$`, 'gm'),
        (_, ind, alt) => `${ind}{% video src="${got.local}"${alt ? ` title="${q(alt)}"` : ''} /%}`);
      md = md.replace(new RegExp(`!\\[([^\\]]*)\\]\\(${u.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\)`, 'g'), (_, alt) => `[▶ ${alt || 'video'}](${got.local})`);
    } else if (got) { report.images++; md = md.split(`](${u})`).join(`](${got.local})`); }
    else if (/^https?:/.test(real) && real !== u) md = md.split(`](${u})`).join(`](${real})`);
  }
  return md;
}

function frontmatter(md, fallbackTitle, about) {
  let meta = {};
  const fm = md.match(/^---\n([\s\S]*?)\n---\n?/);
  if (fm) {
    for (const line of fm[1].split('\n')) { const m = line.match(/^(\w+):\s*(.*)$/); if (m) meta[m[1]] = m[2].replace(/^['"]|['"]$/g, ''); }
    md = md.slice(fm[0].length);
  }
  let title = fallbackTitle;
  const h1 = md.match(/^\s*#\s+(.+)\s*\n/);
  if (h1) { title = h1[1].replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').trim(); md = md.slice(h1[0].length); }
  // the page description opens the .md export as an ordinary paragraph; show it as the lead line again
  const plainText = (t) => stripTags(unesc(t)).replace(/[`*_]/g, '').trim(), first = md.trim().split(/\n\s*\n/)[0];
  if (about && !meta.description && plainText(first) && about.has(plainText(first))) { meta.description = plainText(first); md = md.trim().slice(first.length); }
  const lines = ['---', `title: "${q(unesc(stripTags(title || 'Untitled')))}"`];
  if (meta.description && meta.description !== '>-') lines.push(`description: "${q(meta.description)}"`);
  lines.push('---', '');
  return lines.join('\n') + md.trim() + '\n';
}

// GitBook's .md export appends page-level boilerplate; drop it.
function cleanExport(md) {
  return md.replace(/\r\n/g, '\n').replace(/\n#{1,3} Agent Instructions\nThis documentation is published with GitBook[\s\S]*$/, '\n').replace(/^>\s*For the complete documentation index[^\n]*\n+/i, '').replace(/&#x20;/g, ' ').replace(/\n*\[(Previous|Next)\]\([^)]*\)\s*$/g, '')
    .replace(/\n+Last updated \d+.*$/i, '').replace(/^\s*\n/, '');
}

async function convertPage(page, ctx0) {
  const ctx = { ...ctx0, slug: page.slug || 'index', isIndex: true };
  let md;
  if (page.file) {
    if (!fs.existsSync(page.file)) { warn(page.slug, 'file listed in SUMMARY.md is missing'); return null; }
    md = fs.readFileSync(page.file, 'utf8');
    ctx.file = page.file; ctx.relFile = path.relative(ctx0.dir, page.file).split(path.sep).join('/');
  } else {
    md = await get(page.url.replace(/\/$/, '') + '.md').catch(() => null);
    if (!page.hidden && (!md || /^\s*<!doctype html/i.test(md))) md = await get(page.url, {}).catch(() => null);
    if (!md || /^\s*<!doctype html/i.test(md)) { warn(page.slug, 'could not fetch markdown'); return null; }
    if (/The URL `[^`]*` does not exist|^#\s*Page not found/im.test(md.slice(0, 600))) { if (page.slug) warn(page.slug, 'GitBook returned its 404 page — skipped'); return null; }
  }
  md = cleanExport(md);
  // protect fenced code from transforms
  const fences = [];
  const protect = (s) => s.replace(/^(```+|~~~+)[^\n]*\n[\s\S]*?\n\1[ \t]*$/gm, (m) => {
    // keep {% code %} wrappers outside; only inner fence is protected
    fences.push(m); return `\u0000F${fences.length - 1}\u0000`;
  });
  const rawFence = (f) => {
    if (!/\{%/.test(f.split('\n').slice(1).join('\n'))) return f;
    return f.replace(/^([`~]+[^\n]*?)(?:[ \t]*\{%([^%\n]*)%\})?\n/, (m, head, a) => `${head.trimEnd() || head} {% ${a ? a.trim() + ' ' : ''}process=false %}\n`);
  };
  const restore = (s) => s.replace(/\u0000F(\d+)\u0000/g, (_, i) => rawFence(fences[+i]));
  // code-with-title wrapper needs the fence visible → handle before protecting
  md = md.replace(/\{%\s*code([^%]*)%\}\s*\n(```+)([^\n]*)\n([\s\S]*?)\n\2\s*\n?\{%\s*endcode\s*%\}/g, (_, a, fence, lang, body) => {
    const title = (a.match(/title="([^"]*)"/) || [])[1];
    return `${fence}${lang.trim() || 'text'}${title ? ` {% title="${q(title)}" %}` : ''}\n${body}\n${fence}`;
  });
  md = md.replace(/<pre[^>]*>\s*<code(?:\s+class="lang-([\w+-]+)")?[^>]*>([\s\S]*?)<\/code>\s*<\/pre>/gi, (_, lang, body) => {
    const code = decode(body.replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '')).replace(/\*\*/g, '').replace(/\n+$/, '');
    return `\n\`\`\`${lang || 'text'}\n${code}\n\`\`\`\n`;
  });
  md = protect(md);
  for (let prev; prev !== md;) { prev = md; md = md.replace(/(`[^`\n]+)``(?=[^`\n]+`)/, '$1`, `'); }
  md = convertHtml(md, ctx);
  md = md.replace(/!\[[^\]]*\]\(\s*\)/g, ''); // a picture with no address would stop the build
  md = convertBlocks(md, ctx);
  md = rewriteLinks(md, ctx);
  // Markdoc block tags must sit at column 0 on their own line, separated from lists/paragraphs.
  md = md.replace(/^[ \t]+(\{%[^%]*%\})[ \t]*$/gm, '$1')
    .replace(/([^\n])\n(\{%[^%]*%\}[ \t]*)$/gm, '$1\n\n$2')
    .replace(/^(\{%[^%]*%\})[ \t]*\n(?!\n)/gm, '$1\n\n');
  md = restore(md);
  md = await localizeImages(md, ctx);
  md = frontmatter(md, page.title || page.slug, ctx.abouts);
  if (page.hidden) md = md.replace(/^---\n/, '---\npagefind: false\n'); // reachable by link, like on GitBook, but not in search
  md = md.replace(/^#{1,6}[ \t]*(\*\*)?[ \t]*(\*\*)?[ \t]*$/gm, '').replace(/\n{3,}/g, '\n\n');
  const out = path.join(DOCS, (page.slug || 'index') + (page.slug ? '' : '') + '.mdoc');
  const target = page.slug ? path.join(DOCS, page.slug + '.mdoc') : path.join(DOCS, 'index.mdoc');
  ensureDir(path.dirname(target));
  fs.writeFileSync(target, md);
  report.pages++;
  return { slug: page.slug, title: md.match(/^title: "(.*)"$/m)[1].replace(/\\"/g, '"') };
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
  for (const [f, to] of [['markdoc.config.mjs'], ['llms.mjs'], ['package.tmpl.json', 'package.json'], ['tsconfig.json'], ['README.md']]) {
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
    const accent = readable(t.brand, t.bg, t.ink);
    const v = { '--ub-brand': t.brand, '--sl-color-accent': accent, '--sl-color-accent-high': accent, '--sl-color-accent-low': mix(t.bg, t.brand, 0.14), '--sl-color-bg': t.bg, '--sl-color-black': t.bg, '--sl-color-white': t.ink,
      '--sl-color-gray-1': mix(t.ink, t.bg, 0.08), '--sl-color-gray-2': mix(t.ink, t.bg, 0.16), '--sl-color-gray-3': readable(mix(t.ink, t.bg, 0.4), t.bg, t.ink), '--sl-color-gray-4': mix(t.ink, t.bg, 0.55), '--sl-color-gray-5': mix(t.ink, t.bg, 0.8), '--sl-color-gray-6': mix(t.ink, t.bg, 0.92), '--sl-color-gray-7': mix(t.ink, t.bg, 0.96), '--sl-color-text-invert': t.bg };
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
  try { const r = await fetch(baseUrl, { headers: { 'user-agent': UA['user-agent'], accept: 'text/html' }, redirect: 'follow' }); if (!r.ok) return; html = await r.text(); } catch { return; }
  const unwrap = (u) => { try { const x = new URL(decode(u), baseUrl); return x.pathname.includes('/~gitbook/image') && x.searchParams.get('url') ? x.searchParams.get('url') : x.href; } catch { return null; } };
  const dl = async (u, name) => { try { const r = await get(u, { binary: true }); if (!r || !r.buf.length) return null; const ext = /svg/.test(r.type) ? '.svg' : /jpe?g/.test(r.type) ? '.jpg' : /webp/.test(r.type) ? '.webp' : '.png'; return { buf: r.buf, file: name + ext }; } catch { return null; } };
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
  base = String(args.url).replace(/\/+$/, '');
  if (!args['no-brand']) { await fetchBrand(base); if (brand.applied.length) step(`Copied ${brand.applied.join(', ')} from the GitBook site`); }
  disc = await discoverOnline(base);
} else {
  dir = path.resolve(args.from);
  disc = discoverLocal(dir);
}
if (brandArg) { const b = brandArg, n = brand.colors || { light: { bg: [255, 255, 255], ink: [28, 28, 32] }, dark: { bg: [27, 27, 31], ink: [252, 252, 253] } }; brand.colors = { light: { ...n.light, brand: b }, dark: { ...n.dark, brand: b } }; }
if (headerArg) { const h = headerArg, ink = contrast([255, 255, 255], h) >= 4.5 ? [255, 255, 255] : [20, 20, 24]; brand.header = { light: { bg: h, ink }, dark: { bg: h, ink } }; }
step(`Found ${c.b(disc.pages.length)} pages on ${base || dir} ${c.d(`(via ${disc.src})`)}`);
let siteTitle = args.name;
const gbIds = new Set();
const abouts = new Set(disc.pages.map((p) => stripTags(unesc(p.about || '')).replace(/[`*_]/g, '').trim()).filter(Boolean));
const written = (await pool(disc.pages, 6, async (p) => {
  try { return await convertPage(p, { base, dir, gbIds, abouts }); }
  catch (e) { warn(p.slug, e.message); return null; }
})).filter(Boolean);
// GitBook keeps pages out of its menu and llms.txt that other pages still link to, and it forwards old
// addresses. Follow every link we have no page for: convert the hidden page, or point at where GitBook forwards.
const encPath = (p) => p.split('/').map(encodeURIComponent).join('/');
// Follow a site's own forwards by hand, and never fetch an address outside the site we were asked to convert.
async function follow(url) {
  let at = new URL(url);
  for (let hop = 0; hop < 6; hop++) {
    const r = await fetch(at, { headers: { 'user-agent': UA['user-agent'], accept: 'text/html' }, redirect: 'manual', signal: AbortSignal.timeout(20000) });
    const to = r.status >= 300 && r.status < 400 && r.headers.get('location');
    if (!to) { await r.body?.cancel(); return r.ok ? { url: at.href } : {}; }
    at = new URL(to, at);
    if (at.origin !== new URL(base).origin) return at.protocol === 'https:' && /[a-z]$/i.test(at.hostname) && !/(^|\.)(localhost|local|internal)$/i.test(at.hostname) ? { away: at.href } : {};
  }
  return {};
}
const MAX_HIDDEN = 500;
const forwards = []; // { from, slug, to }: an address GitBook forwards, as linked and as our slug, and where it goes
const hiddenPages = [];
const known = new Map(written.map((w) => [w.slug, w]));
const adding = new Map();
const homeRel = base ? await fetch(base, { headers: { 'user-agent': UA['user-agent'], accept: 'text/html' }, redirect: 'follow' }).then((r) => urlToRel(r.url, base), () => null) : null;
async function addHidden(rel) {
  const slug = toSlug(rel);
  if (known.has(slug)) return slug;
  if (homeRel !== null && slug === toSlug(homeRel)) return ''; // the docs root forwards here, so it is our home page
  if (!adding.has(slug) && adding.size >= MAX_HIDDEN) { warn(slug, `more than ${MAX_HIDDEN} pages hidden from the menu, this one was left out`); return null; }
  if (!adding.has(slug)) adding.set(slug, (async () => {
    const page = { slug, url: `${base}/${encPath(rel)}`, title: null, hidden: true };
    const w = await convertPage(page, { base, dir, gbIds, abouts }).catch(() => null);
    if (!w) return null;
    disc.pages.push(page); written.push(w); known.set(slug, w); hiddenPages.push(slug);
    return slug;
  })());
  return adding.get(slug);
}
const docFiles = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? docFiles(path.join(d, e.name)) : [path.join(d, e.name)]));
const LINK = /\]\((\/(?!\/)[^)#\s]*)(?:#[^)\s]*)?\)|href="(\/(?!\/)[^"#]*)/g;
const linkSlug = (u) => { try { u = decodeURIComponent(u); } catch {} return u.replace(/^\/|\/$/g, ''); };
const gbMap = {}, asked = new Set();
async function resolveId(key) {
  const [kind, id] = key.split('/');
  const b = new URL(base);
  for (const u of [`${b.origin}${b.pathname.replace(/\/$/, '')}/${kind}/${id}`, `${b.origin}/${kind}/${id}`]) {
    try {
      const r = await fetch(u, { headers: UA, redirect: 'follow' });
      const type = r.headers.get('content-type') || '';
      if (!r.ok) continue;
      if (kind === 'pages' && r.url !== u) { const rel = urlToRel(r.url, base), sl = rel === null ? null : await addHidden(rel); if (sl !== null) { gbMap[key] = '/' + (sl ? sl + '/' : ''); return; } }
      if (kind === 'files' && !/text\/html/.test(type)) {
        const cd = r.headers.get('content-disposition') || '';
        const fname = (cd.match(/filename\*?=(?:UTF-8'')?"?([^";]+)/i) || [])[1] || path.basename(new URL(r.url).pathname) || id;
        const name = id.slice(0, 8) + '-' + decodeURIComponent(fname).replace(/[^\w.-]+/g, '_');
        fs.writeFileSync(path.join(ASSETS, name), Buffer.from(await r.arrayBuffer()));
        gbMap[key] = '/assets/' + name; return;
      }
    } catch {}
  }
}
for (let round = 0; base && round < 6; round++) {
  const ids = [...gbIds].filter((k) => !asked.has(k)), dead = new Set();
  for (const f of docFiles(DOCS)) for (const m of fs.readFileSync(f, 'utf8').matchAll(LINK)) { const t = linkSlug(m[1] || m[2]); if (t && !t.startsWith('assets/') && !known.has(t) && !asked.has(t)) dead.add(t); }
  if (!ids.length && !dead.size) break;
  [...ids, ...dead].forEach((x) => asked.add(x));
  await pool(ids, 4, resolveId);
  await pool([...dead], 4, async (t) => {
    try {
      const was = asWritten.get(t) || t, r = await follow(`${base}/${encPath(was)}`);
      if (r.away) forwards.push({ from: was, slug: t, to: r.away }); // forwarded to another site
      const rel = r.url ? urlToRel(r.url, base) : null;
      if (rel === null) return;
      const slug = await addHidden(rel);
      if (slug !== null && slug !== t) forwards.push({ from: was, slug: t, to: '/' + (slug ? slug + '/' : '') });
    } catch {}
  });
}
if (forwards.length) {
  const to = new Map(forwards.map((x) => [x.slug, x.to]));
  for (const f of docFiles(DOCS)) { const src = fs.readFileSync(f, 'utf8'); const out = src.replace(LINK, (m, a, b) => { const t = to.get(linkSlug(a || b)); return t ? m.replace(a || b, () => t) : m; }); if (out !== src) fs.writeFileSync(f, out); }
}
step(`Converted ${c.b(report.pages)} pages${hiddenPages.length ? ` (${hiddenPages.length} hidden from the menu but linked)` : ''}, self-hosted ${c.b(report.images)} images${report.videos.length ? `, turned ${c.b(report.videos.length)} GIFs into MP4` : ''}`);
if (!siteTitle) siteTitle = siteH1 || (written.find((w) => w.slug === '') || {}).title || (base ? new URL(base).host : 'Docs');
// post-pass: resolve GitBook object IDs (/pages/<id>, /files/<id>) left by the .md export
const titleIndex = Object.fromEntries(written.map((w) => [w.title.replace(/[`*_]/g, '').toLowerCase().trim(), w.slug]));
const slugSet = new Set(written.map((w) => w.slug));
const walkDocs = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? walkDocs(path.join(d, e.name)) : [path.join(d, e.name)]);
for (const f of walkDocs(DOCS)) {
  const pageSlug = path.relative(DOCS, f).replace(/\.mdoc$/, '').replace(/(^|\/)index$/, '');
  let src = fs.readFileSync(f, 'utf8');
  src = src.replace(/\[((?:\\.|[^\]\\])*)\]\(__GBID_(pages|files)_([A-Za-z0-9]+)__\)/g, (m, text, kind, id) => {
    const key = `${kind}/${id}`;
    if (gbMap[key]) return `[${text}](${gbMap[key]})`;
    const norm = stripTags(text).replace(/[`*_]/g, '').toLowerCase().trim();
    let bySlug = titleIndex[norm];
    if (bySlug === undefined && norm.length >= 4) {
      const key = norm.replace(/[^a-z0-9]+/g, '-');
      const hits = written.filter((w) => (w.slug.split('/').pop() || '').startsWith(key) || w.title.replace(/[`*_]/g, '').toLowerCase().startsWith(norm));
      if (hits.length === 1) bySlug = hits[0].slug;
    }
    if (kind === 'pages' && bySlug !== undefined) return `[${text}](/${bySlug ? bySlug + '/' : ''})`;
    warn(pageSlug || 'index', `unresolved GitBook ${kind === 'pages' ? 'page' : 'file'} link "${text}" (${id})${kind === 'files' ? ' — download it from GitBook and put it in public/assets' : ''}`);
    return kind === 'files' && base ? `[${text}](${new URL(base).origin}${new URL(base).pathname.replace(/\/$/, '')}/files/${id})` : text;
  }).replace(/\{% linkcard title="([^"]*)" href="__GBID_(pages|files)_([A-Za-z0-9]+)__"([^%]*)\/%\}/g, (m, title, kind, id, rest) => {
    const key = `${kind}/${id}`;
    const t = title.replace(/\\"/g, '"');
    const bySlug = titleIndex[t.toLowerCase().trim()];
    const href = gbMap[key] || (kind === 'pages' && bySlug !== undefined ? `/${bySlug ? bySlug + '/' : ''}` : null);
    if (href) return `{% linkcard title="${title}" href="${href}"${rest}/%}`;
    warn(pageSlug || 'index', `card "${t}" pointed at an unresolved GitBook ${kind} (${id}) — shown as plain text`);
    return `**${t}**`;
  }).replace(/__GBID_(pages|files)_([A-Za-z0-9]+)__/g, (m, kind, id) => { warn(pageSlug || 'index', `unresolved GitBook ${kind} id ${id}`); return '#'; });
  // dead internal links
  for (const m of src.matchAll(/\]\((\/[^)#\s]*)(#[^)\s]*)?\)|href="(\/[^"#]*)/g)) {
    const t = (m[1] || m[3]).replace(/^\/|\/$/g, '');
    if (t === '' || t.startsWith('assets/') || slugSet.has(t)) continue;
    warn(pageSlug || 'index', `link to /${t}/ — no such page${base ? ' (nothing readable at that address on GitBook either)' : ''}`);
  }
  fs.writeFileSync(f, src);
}
// no usable home page → generate one from the top-level sections
if (!slugSet.has('')) {
  const top = disc.nav.filter((n) => n.label);
  const cards = top.map((n) => {
    const first = (function find(x) { if (x.slug !== undefined && slugSet.has(x.slug)) return x.slug; for (const c of x.children) { const r = find(c); if (r !== null) return r; } return null; })(n);
    const kids = n.children.map((c) => c.label).filter(Boolean);
    const desc = kids.slice(0, 4).join(' · ') + (kids.length > 4 ? ` · +${kids.length - 4} more` : '');
    return first !== null ? `{% linkcard title="${q(n.label)}" href="/${first ? first + '/' : ''}"${desc ? ` description="${q(desc)}"` : ''} /%}` : '';
  }).filter(Boolean);
  const t = siteTitle || args.name || 'Documentation';
  fs.writeFileSync(path.join(DOCS, 'index.mdoc'), `---\ntitle: "${q(t)}"\ntemplate: splash\nhero:\n  tagline: "Everything you need to use and build on ${q(t.replace(/\s*(docs?|documentation|whitepaper|wiki|gitbook|guides?)$/i, ''))}."\n---\n\n{% cardgrid %}\n${cards.join('\n')}\n{% /cardgrid %}\n`);
  written.push({ slug: '', title: t });
  report.warnings.push('index: GitBook had no root page — generated a landing page from the sidebar sections');
}
// post-pass: link cards titled with a filename → the target page's real title
const titleBySlug = Object.fromEntries(written.map((w) => [w.slug, w.title]));
const walkFiles = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? walkFiles(path.join(d, e.name)) : [path.join(d, e.name)]);
for (const f of walkFiles(DOCS)) {
  const src = fs.readFileSync(f, 'utf8');
  const out = src.replace(/\{% linkcard title="([^"]*)" href="(\/[^"#]*)([^"]*)"/g, (m, t, h, hash) => {
    const slug = h.replace(/^\/|\/$/g, '');
    if (titleBySlug[slug] !== undefined && (/\.md$/i.test(t) || /^readme$/i.test(t) || t === h)) return `{% linkcard title="${q(titleBySlug[slug])}" href="${h}${hash}"`;
    return m;
  });
  if (out !== src) fs.writeFileSync(f, out);
}
if (args.demo) {
  const who = siteTitle.replace(/\s*(docs?|documentation|whitepaper|wiki|gitbook|guides?)$/i, '');
  const note = `Unofficial preview, not affiliated with ${who}.${typeof args.demo === 'string' ? ' ' + args.demo : ''}`;
  for (const f of walkDocs(DOCS)) {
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
  for (const x of forwards) { const from = `${bp}/${encPath(x.from)}`; if (!redirects.pairs.some((p) => p.from === from)) redirects.pairs.push({ from, to: x.to }); } // addresses GitBook itself forwarded
  // pages whose path changed beyond the base-path move (slug cleanup, e.g. dots) need their own rule
  const strip = (p) => (bp && (p === bp || p.startsWith(bp + '/')) ? p.slice(bp.length) || '/' : p);
  const exact = redirects.pairs.filter((x) => strip(x.from).replace(/\/?$/, '/') !== x.to);
  redirects.exact = exact;
  const nlFrom = (p) => p.replace(/:/g, '%3A').replace(/\*/g, '%2A'); // ":" and "*" are wildcards in these files
  const vFrom = (p) => p.replace(/[:*+?(){}\[\]\\]/g, '\\$&');
  const nl = [`# Old GitBook URLs → new pages (Netlify + Cloudflare Pages)`];
  for (const x of exact) nl.push(`${nlFrom(x.from)}  ${x.to}  301`, `${nlFrom(x.from)}/  ${x.to}  301`);
  if (bp) nl.push(`${bp}  /  301`, `${bp}/  /  301`, `${bp}/*  /:splat  301`);
  const vRedirects = [
    // Vercel applies trailingSlash first (/a/b → /a/b/), so each source is matched with its slash
    ...exact.flatMap((x) => [{ source: vFrom(x.from) + '/', destination: x.to, statusCode: 301 }, { source: vFrom(x.from), destination: x.to, statusCode: 301 }]),
    ...(bp ? [{ source: bp, destination: '/', statusCode: 301 }, { source: `${bp}/:path(.*)`, destination: '/:path', statusCode: 301 }] : []),
  ];
  if (nl.length > 1) fs.writeFileSync(path.join(OUT, 'public/_redirects'), nl.join('\n') + '\n');
  fs.writeFileSync(path.join(OUT, 'public/vercel.json'), JSON.stringify({ trailingSlash: true, ...(vRedirects.length ? { redirects: vRedirects } : {}) }, null, 2) + '\n');
  fs.writeFileSync(path.join(OUT, 'vercel.json'), JSON.stringify({ outputDirectory: 'dist', trailingSlash: true, ...(vRedirects.length ? { redirects: vRedirects } : {}) }, null, 2) + '\n');
  fs.writeFileSync(path.join(OUT, 'redirects.json'), JSON.stringify(redirects, null, 2) + '\n');
  step(`Mapped ${c.b(redirects.pairs.length)} old GitBook URLs${bp ? ` (${bp}/* → /*)` : ''}${redirects.exact.length ? `, ${redirects.exact.length} renamed page${redirects.exact.length > 1 ? 's' : ''}` : ''} for Vercel, Netlify and Cloudflare`);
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
  const b = await run('npx', ['astro', 'build'], { quiet: true });
  if (b.code) { console.error(b.out.split('\n').filter((l) => /error|invalid|Location|mdoc|- /i.test(l)).join('\n')); console.error('Build failed — see above.'); process.exit(1); }
  step(`Built the static site in ${((Date.now() - tb) / 1000).toFixed(1)}s ${c.d('(dist/)')}`);
  const llmsTxt = fs.readFileSync(path.join(OUT, 'dist/llms.txt'), 'utf8');
  const llmsLinks = [...llmsTxt.matchAll(/^- \[.*?\]\((\S+?\.md)\)/gm)].map((m) => decodeURIComponent(new URL(m[1], 'https://x').pathname));
  const llmsOk = llmsLinks.filter((p) => fs.existsSync(path.join(OUT, 'dist', p))).length;
  step(`llms.txt for AI agents: ${llmsOk}/${llmsLinks.length} pages available as Markdown`);
  const ck = await run('node', [path.join(HERE, 'check.mjs'), 'dist'], { quiet: true });
  if (redirects.pairs.length) {
    // apply the same wildcard rule the hosts use, then make sure every target is a real built page
    const bp = redirects.basePath;
    const apply = (p) => { const ex = (redirects.exact || []).find((x) => x.from === p); if (ex) return ex.to; return bp && (p === bp || p.startsWith(bp + '/')) ? p.slice(bp.length) || '/' : p; };
    const missing = redirects.pairs.filter(({ from }) => {
      if (/^https?:/.test(apply(from))) return false;
      const t = apply(from).replace(/\/?$/, '/');
      return !fs.existsSync(path.join(OUT, 'dist', decodeURIComponent(t), 'index.html'));
    });
    step(`Old URLs: ${redirects.pairs.length - missing.length}/${redirects.pairs.length} have a built target page${missing.length ? c.y(` — missing: ${missing.slice(0, 5).map((m) => m.from).join(', ')}`) : ''}`);
  }
  step(`Link check: ${ck.out.split('\n')[0]}`);
  console.log(`\n${c.b('Next')}: preview with ${c.b(`cd ${path.relative(process.cwd(), OUT)} && npx astro preview`)}, then deploy dist/ to Vercel, Netlify or Cloudflare Pages.`);
} else {
  console.log(`\n${c.b('Next')}: ${c.b(`cd ${path.relative(process.cwd(), OUT)} && npm install && npm run build`)}, or rerun with --build.${nodeOk(process.versions.node) ? '' : ` Building needs Node ${NEEDS.join('.')} or newer (this is ${process.versions.node}).`}`);
}
