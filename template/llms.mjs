// Writes three things into dist/ on every build, so AI agents can read these docs:
//   /llms.txt       an index of every page, grouped like the sidebar (https://llmstxt.org)
//   /llms-full.txt  all pages in one file
//   /<page>.md      each page as plain Markdown, at the address GitBook used for it
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const attr = (s, name) => { const m = s.match(new RegExp(`${name}="((?:\\\\.|[^"\\\\])*)"`)); return m ? m[1].replace(/\\(.)/g, '$1') : ''; };

// One Markdoc tag; a quoted value may itself contain % or }.
const TAG = /\{%(?:"(?:\\.|[^"\\])*"|[^"%])*%\}/;

/** Markdoc page body → plain Markdown. Code blocks are left exactly as written. */
export function toMarkdown(body, abs) {
  // Take code blocks out first, line by line: a block closes on the same character, at least as many times as it opened.
  const code = [], kept = [];
  let open = null;
  for (const line of body.split('\n')) {
    if (open) {
      open.lines.push(line);
      const end = line.match(open.end); // same quote depth, at most 3 spaces deeper than the opening line
      if (end && end[1].length <= open.indent + 3 && end[2][0] === open.fence[0] && end[2].length >= open.fence.length) { code.push(open.lines.join('\n')); open = null; }
      continue;
    }
    const m = line.match(/^([ \t>]*(?:(?:[-*+]|\d+[.)])[ \t]+)?)(`{3,}|~{3,})(.*)$/);
    if (!m || (m[2][0] === '`' && m[3].includes('`'))) { kept.push(line); continue; }
    const tag = m[3].match(TAG)?.[0] || '', title = attr(tag, 'title');
    if (title) kept.push(`${m[1]}**${title}**`, m[1].replace(/[-*+]|\d+[.)]/, (x) => ' '.repeat(x.length)).trimEnd());
    open = { fence: m[2], indent: m[1].replace(/^.*>/, '').length, end: new RegExp(`^(?:[ \\t]*>){${(m[1].match(/>/g) || []).length}}([ \\t]*)(\`{3,}|~{3,})[ \\t]*$`), lines: [`${title ? m[1].replace(/[-*+]|\d+[.)]/, (x) => ' '.repeat(x.length)) : m[1]}${m[2]}${m[3].replace(TAG, '').trim()}`] };
    kept.push(`\u0000C${code.length}\u0000`);
  }
  if (open) code.push(open.lines.join('\n').trimEnd()); // never closed: Markdown treats the rest of the page as code
  body = kept.join('\n');
  const inline = [];
  body = body.replace(/(`+)(?!`)([^\n]*?[^`\n])\1(?!`)/g, (m) => { inline.push(m); return `\u0000I${inline.length - 1}\u0000`; });
  body = body
    .replace(/\{%\s*(?:linkcard|doccard|card)\b((?:"(?:\\.|[^"\\])*"|[^"%])*)\/?%\}/g, (_, a) => {
      const href = attr(a, 'href'), title = attr(a, 'title'), desc = attr(a, 'description');
      return `- ${href ? `[${title}](${href})` : `**${title}**`}${desc && desc !== href ? `: ${desc}` : ''}`;
    })
    .replace(/\{%\s*math(?:block)?\b((?:"(?:\\.|[^"\\])*"|[^"%])*)\/%\}/g, (_, a) => `$$${attr(a, 'tex')}$$`)
    .replace(/\{%\s*video\b((?:"(?:\\.|[^"\\])*"|[^"%])*)\/%\}/g, (_, a) => `[${attr(a, 'title') || 'Video'}](${attr(a, 'src')})`)
    .replace(/^(#{1,6} .*?)[ \t]*\{% id="[^"]*" %\}[ \t]*$/gm, '$1')
    .replace(/\{%\s*aside\b((?:"(?:\\.|[^"\\])*"|[^"%])*)%\}/g, (_, a) => {
      const kind = { caution: 'Warning', danger: 'Danger', tip: 'Tip' }[attr(a, 'type')] || 'Note';
      return `**${attr(a, 'title') || kind}**\n`;
    })
    .replace(/\{%\s*step\b((?:"(?:\\.|[^"\\])*"|[^"%])*)%\}/g, (_, a) => `**Step${attr(a, 'title') ? `: ${attr(a, 'title')}` : ''}**\n`)
    .replace(/\{%\s*expandable\b((?:"(?:\\.|[^"\\])*"|[^"%])*)%\}/g, (_, a) => `**${attr(a, 'title')}**\n`)
    .replace(/\{%\s*tabitem\b((?:"(?:\\.|[^"\\])*"|[^"%])*)%\}/g, (_, a) => `**${attr(a, 'label')}**\n`)
    .replace(/^[ \t]*\{%(?:"(?:\\.|[^"\\])*"|[^"%])*%\}[ \t]*$/gm, '') // closing tags and wrappers
    .replace(/\]\((\/(?!\/)[^)\s]*)/g, (_, u) => `](${abs(u)}`);
  return body
    .replace(/\n{3,}/g, '\n\n').trim()
    .replace(/\u0000I(\d+)\u0000/g, (_, i) => inline[+i])
    .replace(/\u0000C(\d+)\u0000/g, (_, i) => code[+i]) + '\n';
}

function readPages(dir, root = dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const f = path.join(dir, e.name);
    if (e.isDirectory()) return readPages(f, root);
    if (!/\.(mdoc|md|mdx)$/.test(e.name) || e.name.startsWith('_')) return [];
    const src = fs.readFileSync(f, 'utf8').replace(/\r\n/g, '\n');
    const [, front = '', body = src] = src.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/) || [];
    if (/^draft:\s*true/m.test(front)) return [];
    const field = (k) => { const v = (front.match(new RegExp(`^${k}:[ \\t]*(.+)$`, 'm')) || [])[1]?.trim() ?? ''; return /^".*"$/.test(v) ? v.slice(1, -1).replace(/\\(.)/g, '$1') : v.replace(/^'(.*)'$/, '$1'); };
    const slug = path.relative(root, f).split(path.sep).join('/').replace(/\.\w+$/, '').replace(/(^|\/)index$/, '');
    return [{ slug, title: field('title') || slug, description: field('description'), hidden: /^pagefind:\s*false/m.test(front), body }];
  });
}

export function writeLlms({ docs, dist, site, title, sidebar }) {
  const abs = (u) => (site ? new URL(u, site).href : u);
  const pages = readPages(docs);
  const bySlug = new Map(pages.map((p) => [p.slug, p]));
  const md = (p) => `/${p.slug || 'index'}.md`;
  const line = (p) => `- [${p.title.replace(/([[\]])/g, '\\$1')}](${abs(encodeURI(md(p)))})${p.description ? `: ${p.description}` : ''}`;
  const seen = new Set();
  const collect = (items) => items.flatMap((i) => {
    if (i.items) return collect(i.items);
    const p = typeof i.link === 'string' && i.link.startsWith('/') ? bySlug.get(decodeURI(i.link).replace(/^\/|\/$/g, '')) : null;
    if (!p || seen.has(p)) return [];
    seen.add(p); return [p];
  });
  const top = [], groups = [];
  const home = bySlug.get('');
  if (home) { seen.add(home); top.push(home); }
  for (const item of sidebar) {
    const found = collect([item]);
    if (item.items && found.length) groups.push([item.label, found]); else top.push(...found);
  }
  const rest = pages.filter((p) => !seen.has(p) && !p.hidden).sort((a, b) => a.slug.localeCompare(b.slug));
  if (rest.length) groups.push(['Other pages', rest]);
  const ordered = [...top, ...groups.flatMap(([, g]) => g)];
  const out = [`# ${title}`, '', `> Documentation for ${title}. Every page below is plain Markdown. All pages in one file: ${abs('/llms-full.txt')}`, ''];
  if (top.length) out.push('## Start here', '', ...top.map(line), '');
  for (const [label, g] of groups) out.push(`## ${label}`, '', ...g.map(line), '');
  const full = [];
  // A page kept out of search (pagefind: false) still gets its .md copy, but isn't listed.
  for (const p of [...ordered, ...pages.filter((p) => p.hidden && !seen.has(p))]) {
    const text = `# ${p.title}\n\n${toMarkdown(p.body, abs)}`;
    const f = path.join(dist, md(p));
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, text);
    if (ordered.includes(p)) full.push(`${text}\nSource: ${abs(encodeURI(`/${p.slug ? p.slug + '/' : ''}`))}\n`);
  }
  fs.writeFileSync(path.join(dist, 'llms.txt'), out.join('\n').trim() + '\n');
  fs.writeFileSync(path.join(dist, 'llms-full.txt'), full.join('\n---\n\n'));
  return ordered.length;
}

export default function llms({ title, sidebar }) {
  let config;
  return {
    name: 'unbook-llms',
    hooks: {
      'astro:config:done': ({ config: c }) => { config = c; },
      'astro:build:done': ({ dir, logger }) => {
        const n = writeLlms({ docs: fileURLToPath(new URL('content/docs/', config.srcDir)), dist: fileURLToPath(dir), site: config.site, title, sidebar });
        logger.info(`llms.txt lists ${n} pages`);
      },
    },
  };
}
