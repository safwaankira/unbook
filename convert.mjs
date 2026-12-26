// GitBook Markdown → Markdoc. Pure text in, text out: no network and no files, so it can be tested on its own.
//
// The order matters:
//   1. take code (fences, <pre>, inline code) and maths out, so nothing below can touch them
//   2. HTML → Markdown
//   3. GitBook {% blocks %} → a tree → our own tags. Every tag in the result is one we wrote; anything
//      else a page contains is dropped and reported, never passed on to Markdoc.
//   4. links and pictures, then put code and maths back

const OURS = '\u0001'; // stands for "{%" in tags this file writes, so nothing in a page can pass for one

export const decode = (s) => String(s)
  .replace(/&#x([0-9a-f]{1,6});/gi, (m, h) => point(parseInt(h, 16), m)).replace(/&#(\d{1,7});/g, (m, d) => point(+d, m))
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&');
const point = (n, raw) => (n < 32 && n !== 9 && n !== 10 && n !== 13 ? '' : n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff) ? String.fromCodePoint(n) : raw);
export const unesc = (s) => String(s ?? '').replace(/\\([\\`*_{}\[\]()#+\-.!&|<>~$])/g, '$1');
const HTML_TAG = /<\/?[a-z][^<>]*>/gi;
export const stripTags = (s) => decode(String(s).replace(/<br\s*\/?>/gi, ' ').replace(HTML_TAG, '')).replace(/\s+/g, ' ').trim();
export const attr = (tag, name) => { const m = tag.match(new RegExp(`[\\s"']${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i')); return m ? decode(m[1] ?? m[2]) : null; };
/** A quoted Markdoc attribute value, on one line. */
export const q = (s) => String(s ?? '').replace(/[\u0000\s]+/g, ' ').trim().replace(/\\/g, '\\\\').replace(/"/g, '\\"');
const encHref = (h) => decode(h).trim().replace(/[\s()<>"]/g, (c) => (c === '(' ? '%28' : c === ')' ? '%29' : encodeURIComponent(c)));

/** Only addresses a docs page should link to. Everything else (javascript:, data:, file:…) comes back as null. */
export function safeHref(h) {
  const s = decode(String(h ?? '')).replace(/[\u0000-\u0020\u007f]+/g, (c) => (/^ +$/.test(c) ? '%20' : '')).replace(/^(%20)+/, '');
  const scheme = s.match(/^([a-z][a-z0-9+.-]*):/i);
  return !scheme || /^(https?|mailto|tel)$/i.test(scheme[1]) ? s : null;
}
/** Heading text → id, the way Starlight does it. */
export const slugify = (t) => t.toLowerCase().replace(/[^\p{L}\p{M}\p{N}\p{Pc}\- ]/gu, '').replace(/ /g, '-');

// Replace every <tag …>…</tag>. Uses indexOf, so a page full of unclosed tags can't make it crawl.
function pairs(s, tag, fn) {
  const low = s.toLowerCase(), open = `<${tag}`, close = `</${tag}>`;
  let out = '', at = 0, i = 0;
  while ((i = low.indexOf(open, i)) !== -1) {
    if (!/[\s>/]/.test(low[i + open.length] || '')) { i += open.length; continue; }
    const gt = low.indexOf('>', i); if (gt === -1) break;
    const end = low.indexOf(close, gt); if (end === -1) break;
    out += s.slice(at, i) + fn(s.slice(gt + 1, end), s.slice(i, gt + 1));
    at = i = end + close.length;
  }
  return out + s.slice(at);
}

// ---------- 1. code and maths ----------
export function takeCode(md) {
  const box = { blocks: [], inline: [], math: [], ids: [] };
  const F = (b) => `\u0000F${box.blocks.push(b) - 1}\u0000`;
  const I = (code) => `\u0000I${box.inline.push(code) - 1}\u0000`;
  // fences, line by line: closed by the same character, at least as many times, at about the same depth
  const kept = []; let open = null;
  for (const line of md.split('\n')) {
    if (open) {
      const end = line.match(open.end);
      if (end && end[1].length <= open.indent + 3 && end[2][0] === open.fence[0] && end[2].length >= open.fence.length) { open.closed = line; open = null; } else open.lines.push(line);
      continue;
    }
    const m = line.match(/^([ \t>]*(?:(?:[-*+]|\d{1,9}[.)])[ \t]+)*)(`{3,}|~{3,})(.*)$/);
    if (!m || (m[2][0] === '`' && m[3].includes('`'))) { kept.push(line); continue; }
    const quotes = (m[1].match(/>/g) || []).length;
    open = { fence: m[2], indent: m[1].replace(/^.*>/, '').length, lang: (m[3].trim().match(/^[\w+#.-]+/) || [''])[0], lines: [], pad: m[1].replace(/[-*+]|\d+[.)]/g, (x) => ' '.repeat(x.length)), title: '',
      end: new RegExp(`^(?:[ \\t]*>){${quotes}}([ \\t]*)(\`{3,}|~{3,})[ \\t]*$`) };
    kept.push(m[1] + F(open));
  }
  let s = kept.join('\n');
  s = pairs(s, 'pre', (inner, tag) => {
    const code = inner.match(/^\s*<code([^<>]*)>/i);
    const lang = ((code ? code[0] : tag).match(/lang(?:uage)?-([\w+#.-]+)/) || tag.match(/lang(?:uage)?-([\w+#.-]+)/) || [])[1] || '';
    const text = decode(inner.replace(/^\s*<code[^<>]*>/i, '').replace(/<\/code>\s*$/i, '').replace(/<br\s*\/?>/gi, '\n').replace(HTML_TAG, '')).replace(/\n+$/, '');
    return `\n${F({ fence: '```', lang, lines: text.split('\n'), pad: '', title: '' })}\n`;
  });
  // maths: $$ … $$, on one line or as a block
  // GitBook escapes _ and * inside formulas too (\_ is only meant inside \text{…})
  const raw = (tex) => tex.replace(/\\(?:text\w*|math(?:rm|tt|sf|bf)|operatorname)\{[^{}]*\}|\\\\|\\([_*])/g, (m, c) => c || m);
  const M = (tex, block) => `\u0000M${box.math.push({ tex: raw(tex.trim()), block }) - 1}\u0000`;
  const inlineCode = (p) => {
    const runs = [...p.matchAll(/`+/g)].filter((m) => !(p[m.index - 1] === '\\' && p[m.index - 2] !== '\\')); let out = '', at = 0;
    for (let i = 0; i < runs.length; i++) {
      const j = runs.findIndex((r, k) => k > i && r[0].length === runs[i][0].length);
      if (j === -1 || j - i > 400) continue;
      const code = p.slice(runs[i].index + runs[i][0].length, runs[j].index);
      out += p.slice(at, runs[i].index) + (runs[i][0].length === 1 ? code.split('``') : [code]).filter((c) => c.trim()).map(I).join(' '); // GitBook glues neighbours: `a``b`
      at = runs[j].index + runs[j][0].length; i = j;
    }
    return out + p.slice(at);
  };
  s = s.split(/(\n[ \t]*\n|\n(?=[ \t>]*(?:[-*+][ \t]|\d{1,9}[.)][ \t]|#{1,6}[ \t]|>|\|)))/).map((p, i) => (i % 2 ? p : inlineCode(p))).join('');
  s = pairs(s, 'code', (c) => I(decode(c.replace(/<br\s*\/?>/gi, ' ').replace(HTML_TAG, ''))));
  s = s.replace(/(\u0000I\d+\u0000)(?=\u0000I)/g, '$1 ');
  s = s.replace(/^([ \t]*)\$\$[ \t]*\n([^\u0000]*?)\n[ \t]*\$\$[ \t]*$/gm, (_, pad, tex) => pad + M(tex, true))
    .replace(/(?<!\\)\$\$([^$\n\u0000]+)\$\$/g, (m, tex, at, all) => M(tex, /(^|\n)[ \t]*$/.test(all.slice(Math.max(0, at - 80), at)) && /^[ \t]*(\n|$)/.test(all.slice(at + m.length, at + m.length + 80))));
  return { s, box, I };
}
export function putBack(s, box) {
  const fence = (b) => {
    // every line stays inside the list item or quote the block sits in: one that sticks out would end the block early
    const bars = (b.pad.match(/>/g) || []).length, inner = b.pad.replace(/\t/g, '    ');
    const text = !b.pad ? b.lines.join('\n') : b.lines.map((l) => {
      if (bars) return (l.match(/^(?:[ \t]*>)*/)[0].match(/>/g) || []).length >= bars ? l : (inner + l).trimEnd();
      if (!l.trim()) return '';
      const lead = l.match(/^[ \t]*/)[0].replace(/\t/g, '    '); return lead.length >= inner.length ? l : inner + l.trimStart();
    }).join('\n');
    const f = '`'.repeat(Math.max(3, ...[...text.matchAll(/`{3,}/g)].map((x) => x[0].length + 1)));
    const extra = [b.title && `title="${q(b.title)}"`, text.includes('{%') && 'process=false'].filter(Boolean).join(' ');
    return `${f}${b.lang || (extra ? 'text' : '')}${extra ? ` {% ${extra} %}` : ''}\n${text}${text ? '\n' : ''}${b.pad}${f}`;
  };
  const code = (c) => { const run = '`'.repeat(Math.max(0, ...(c.match(/`+/g) || []).map((x) => x.length)) + 1); const pad = /^`|`$|^ .* $/.test(c) ? ' ' : ''; return run + pad + c.replace(/\n/g, ' ') + pad + run; };
  s = s.replace(/^[ \t>]*\|.*$/gm, (l) => l.replace(/\u0000M(\d+)\u0000/g, '\u0000M$1p\u0000')); // a bar would end the table cell
  const tex = (t, bar) => q(bar ? t.replace(/\\\|/g, '\\Vert ').replace(/\|/g, '\\vert ') : t);
  return s.replace(/\u0000F(\d+)\u0000/g, (_, i) => fence(box.blocks[i])).replace(/\u0000I(\d+)(p?)\u0000/g, (_, i, pipe) => (pipe ? code(box.inline[i]).replace(/\|/g, '\\|') : code(box.inline[i])))
    .replace(/\u0000M(\d+)(p?)\u0000/g, (_, i, bar) => `{% math${box.math[i].block && !bar ? 'block' : ''} tex="${tex(box.math[i].tex, bar)}" /%}`)
    .replace(/[ \t]*\u0000H(\d+)\u0000/g, (_, i) => ` {% id="${q(box.ids[i])}" %}`);
}
/** Run fn on everything in a finished page except its code. */
export function outsideCode(src, fn) {
  const lines = src.split('\n'), out = []; let buf = [], fence = null;
  const flush = () => { if (buf.length) out.push(buf.join('\n').split(/((?<![`\\])`[^`\n]+`(?!`))/).map((p, i) => (i % 2 ? p : fn(p))).join('')); buf = []; };
  for (const l of lines) {
    const m = l.match(/^[ \t>]*(?:(?:[-*+]|\d{1,9}[.)])[ \t]+)*(`{3,}|~{3,})(.*)$/);
    if (fence) { out.push(l); if (m && m[1][0] === fence[0] && m[1].length >= fence.length && !m[2].trim()) fence = null; } else if (m && !(m[1][0] === '`' && m[2].includes('`'))) { flush(); fence = m[1]; out.push(l); } else buf.push(l);
  }
  flush();
  return out.join('\n');
}

// ---------- 2. HTML ----------
const SUP = Object.fromEntries([...'0123456789+-=()abcdefghijklmnoprstuvwxyz'].map((c, i) => [c, [...'⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻⁼⁽⁾ᵃᵇᶜᵈᵉᶠᵍʰⁱʲᵏˡᵐⁿᵒᵖʳˢᵗᵘᵛʷˣʸᶻ'][i]])), SUB = Object.fromEntries([...'0123456789+-=()aehijklmnoprstuvx'].map((c, i) => [c, [...'₀₁₂₃₄₅₆₇₈₉₊₋₌₍₎ₐₑₕᵢⱼₖₗₘₙₒₚᵣₛₜᵤᵥₓ'][i]]));
const small = (map, mark) => (inner) => { const t = stripTags(inner); return !t ? '' : [...t].every((c) => map[c]) ? [...t].map((c) => map[c]).join('') : mark + (t.length > 1 ? `(${t})` : t); };

function dropComments(s) { let out = '', at = 0, i; while ((i = s.indexOf('<!--', at)) !== -1) { const e = s.indexOf('-->', i); if (e === -1) break; out += s.slice(at, i); at = e + 3; } return out + s.slice(at); }
function html(s, box, warn) {
  const plain = plainer(box);
  s = dropComments(s).replace(/!\[[^\]\n]{0,2000}\]\(data:[^)\s]*\)/gi, () => { warn('a picture stored inside the page text was left out'); return ''; });
  // icons arrive as <i class="fa-code">:code:</i>, and "ask the assistant" buttons have nothing to open any more
  s = s.replace(/<i\b[^<>]*\bclass="[^"<>]*\bfa-[^<>]*>\s*(?::[\w-]*:)?\s*<\/i>[ \t]?/gi, '');
  s = pairs(s, 'button', (t, tag) => (/\sdata-action=/i.test(tag) ? '' : t));
  // headings keep the address GitBook gave them
  s = s.replace(/^(#{1,6}[ \t][^\n]*?)[ \t]*<a\b([^<>\n]*)>[ \t]*<\/a>[ \t]*$/gm, (m, head, a) => { const id = attr(`<a ${a}>`, 'id') || (attr(`<a ${a}>`, 'href') || '').replace(/^#/, ''); return id ? `${head} \u0000H${box.ids.push(id) - 1}\u0000` : head; });
  s = s.replace(/<a\b(?![^<>]*\bhref\s*=)[^<>]*>[ \t]*<\/a>/gi, '');
  // [text](<address with spaces>) and addresses with brackets → plain encoded addresses
  s = s.replace(/\]\(<([^<>\n]*)>/g, (_, u) => `](${encHref(u)}`).replace(/\]\(([^()\s]{0,1500}(?:\([^()\s]{0,500}\)[^()\s]{0,500}){1,9})(?=[\s)])/g, (_, u) => `](${encHref(u)}`);
  const img = (t) => { const src = attr(t, 'src'); return src ? `![${(attr(t, 'alt') || '').replace(/[[\]\n]/g, ' ').trim()}](${encHref(src)})` : ''; };
  const inline = (x) => {
    x = x.replace(/<img\b[^<>]*>/gi, img);
    x = pairs(x, 'a', (t, tag) => { const h = attr(tag, 'href'); const text = t.replace(/<br\s*\/?>/gi, ' ').replace(HTML_TAG, '').replace(/\s+/g, ' ').trim(); return h ? (text ? `[${text}](${encHref(h)})` : '') : text; });
    for (const [tag, mark] of [['strong', '**'], ['b', '**'], ['em', '*'], ['i', '*'], ['del', '~~'], ['s', '~~']]) x = pairs(x, tag, (t) => (t.trim() ? `${/^\s/.test(t) ? ' ' : ''}${mark}${t.trim()}${mark}${/\s$/.test(t) ? ' ' : ''}` : t));
    x = pairs(x, 'sup', small(SUP, '^')); x = pairs(x, 'sub', small(SUB, '\\_'));
    return x.replace(/(?<!\\)<\/?(mark|u|span|font|kbd|small)(?=[\s/>])[^<>]*>/gi, '');
  };
  const rowsOf = (t) => { const rows = []; pairs(t, 'tr', (r) => { const cells = []; r.replace(/<(t[hd])(?=[\s>])([^<>]*)>([\s\S]*?)(?=<\/t[hd]>|<t[hd][\s>]|$)/gi, (_, k, a, c) => cells.push({ head: /h/i.test(k[1]), attrs: `<x ${a}>`, c })); rows.push(cells); return ''; }); return rows; };
  s = pairs(s, 'table', (inner, tag) => {
    const rows = rowsOf(inner); if (!rows.length) return '';
    if (/data-view\s*=\s*"cards"/i.test(tag)) {
      const heads = rows[0].some((c) => c.head) ? rows.shift() : [];
      const has = (i, name) => heads[i] && new RegExp(`\\s${name}(?=[\\s=>])`, 'i').test(heads[i].attrs);
      const isFile = (h) => /\.(png|jpe?g|gif|svg|webp|avif)([?#]|$)/i.test(h) || /\/~gitbook\/image|\/files\//.test(h);
      const cards = rows.map((r) => {
        let href = null, cover = null; const texts = [], more = [], many = new Set(r.filter((_, i) => !has(i, 'data-hidden')).flatMap((x) => [...x.c.matchAll(/<a\b[^<>]*>/gi)].map((m) => attr(m[0], 'href'))).filter((h) => h && !isFile(h))).size > 1;
        r.forEach((cell, i) => {
          const links = [...cell.c.matchAll(/<a\b[^<>]*>/gi)].map((m) => attr(m[0], 'href')).filter(Boolean), pic = (cell.c.match(/<img\b[^<>]*>/i) || [])[0];
          if (has(i, 'data-card-target')) { href = links[0] || href; return; }
          if (has(i, 'data-card-cover') || has(i, 'data-card-cover-dark')) { cover ||= links[0] || (pic && attr(pic, 'src')); return; }
          const text = plain(cell.c.replace(/<\/(p|li|h\d)>|<br\s*\/?>/gi, ' '));
          const onlyFile = links.length === 1 && isFile(links[0]);
          if (onlyFile || (!text && pic)) { cover ||= onlyFile ? links[0] : attr(pic, 'src'); return; }
          if (has(i, 'data-hidden')) { if (!heads.some((_, k) => has(k, 'data-card-target'))) href ||= links.find((h) => !isFile(h)) || null; return; }
          if (!heads.some((_, k) => has(k, 'data-card-target'))) href ||= links.find((h) => !isFile(h)) || null;
          if (many) pairs(cell.c, 'a', (t, a) => { const h = attr(a, 'href'), w = plain(t); if (h && w && !isFile(h)) more.push(`[${w.replace(/[[\]]/g, ' ')}](${encHref(h)})`); return ''; });
          if (many && links.length && !plain(pairs(cell.c, 'a', () => '')).replace(/[\s·•,|]/g, '')) return; // a cell of links: they go under the text
          if (text && !/^[\w./-]+\.md$/i.test(text)) texts.push(text);
        });
        if (!texts.length && !href) return '';
        return { t: 'card', title: texts[0] || 'Open', desc: texts.slice(1).join(' '), href, cover, more: [...new Set(more)].join(' · ') };
      }).filter(Boolean);
      return cards.length ? `\n\n{% cardgrid %}\n${cards.map((c) => `{% doccard title="${q(c.title)}"${c.href ? ` href="${q(encHref(c.href))}"` : ''}${c.desc ? ` description="${q(c.desc)}"` : ''}${c.cover ? ` image="${q(encHref(c.cover))}"` : ''}${c.more ? ` more="${q(c.more)}"` : ''} %}`).join('\n')}\n{% endcardgrid %}\n\n` : '';
    }
    const cellText = (c) => inline(c.replace(/<li\b[^<>]*>/gi, ' • ').replace(/<\/p>\s*<p\b[^<>]*>|<br\s*\/?>/gi, ' · ')).replace(HTML_TAG, '').replace(/\s+/g, ' ').trim().replace(/(?:· ?){2,}/g, '· ').replace(/^(?:[•·] ?)+/, '').replace(/ · • /g, ' • ').replace(/(?: ·)+$/, '')
      .replace(/\u0000F(\d+)\u0000/g, (_, i) => `\u0000I${box.inline.push(box.blocks[i].lines.map((l) => l.trim()).join(" ")) - 1}p\u0000`) // a table cell holds one line
      .replace(/(?<!\\)\|/g, '\\|').replace(/\u0000I(\d+)\u0000/g, '\u0000I$1p\u0000');
    const md = rows.map((r) => r.map((c) => cellText(c.c))), w = Math.max(...md.map((r) => r.length)); if (!w) return '';
    const line = (r) => `| ${[...r, ...Array(w - r.length).fill('')].join(' | ')} |`;
    return `\n\n${line(md[0])}\n|${' --- |'.repeat(w)}\n${md.slice(1).map(line).join('\n')}\n\n`;
  });
  s = pairs(s, 'figure', (inner) => {
    let cap = ''; const body = pairs(inner, 'figcaption', (c) => { cap = plain(c); return ''; }), t = (body.match(/<img\b[^<>]*>/i) || [])[0];
    if (!t) return body;
    const pic = img(attr(t, 'alt') ? t : t.replace(/^<img/i, `<img alt="${cap.replace(/"/g, '&quot;')}"`));
    return pic ? `\n${pic}${cap ? `\n\n*${cap}*` : ''}\n` : '';
  });
  // <details>, nested or not → the same blocks GitBook's own tags become
  s = pairs(s, 'summary', (t) => `\u0000S${q(plain(t))}\u0000`).replace(/<details\b[^<>]*>\s*(?:\u0000S([^\u0000]*)\u0000)?/gi, (_, t) => `\n{% expandable title="${t || 'Details'}" %}\n`).replace(/\u0000S([^\u0000]*)\u0000/g, '$1').replace(/<\/details>/gi, '\n{% endexpandable %}\n');
  const lists = [];
  s = s.replace(/(?<!\\)<(\/?)(ul|ol|li)(?=[\s>])[^<>]*>(?:\s*<p(?=[\s>])[^<>]*>)?\s*/gi, (_, end, tag) => {
    tag = tag.toLowerCase();
    if (tag !== 'li') { if (end) lists.pop(); else if (lists.length < 12) lists.push({ tag, n: 0 }); return lists.length ? '' : '\n\n'; }
    if (end) return '';
    const l = lists[lists.length - 1]; return `\n${lists.slice(0, -1).map((x) => (x.tag === 'ol' ? '   ' : '  ')).join('')}${l?.tag === 'ol' ? `${++l.n}.` : '-'} `;
  });
  for (let n = 1; n <= 6; n++) s = pairs(s, `h${n}`, (t, tag) => `\n\n${'#'.repeat(n)} ${inline(t).replace(/\s+/g, ' ').trim()}${attr(tag, 'id') ? ` \u0000H${box.ids.push(attr(tag, 'id')) - 1}\u0000` : ''}\n\n`);
  s = inline(s).replace(/<br\s*\/?>/gi, '  \n').replace(/(?<!\\)<p(?=[\s>])[^<>]*>/gi, '\n').replace(/<\/p>/gi, '\n').replace(/(?<!\\)<\/?(div|picture|source|center|section)(?=[\s/>])[^<>]*>/gi, '');
  const left = s.match(/(?<!\\)<\/?[a-z][a-z0-9-]*(\s[^<>]*)?>/gi);
  if (left) warn(`left as text: ${[...new Set(left.map((t) => t.split(/[\s>]/)[0] + '>'))].slice(0, 12).join(' ')}`);
  return s;
}
// HTML and code marks off, for titles and attributes
const plainer = (box) => (s) => stripTags(String(s).replace(/!\[[^\]]{0,2000}\]\([^)]{0,4000}\)/g, '').replace(/\[([^\]]{0,2000})\]\([^)]{0,4000}\)/g, '$1')).replace(/\\([\\`*_{}[\]()#+\-.!|<>~])/g, '$1').replace(/\*\*|~~/g, '')
  .replace(/\u0000I(\d+)p?\u0000/g, (_, i) => box.inline[i]).replace(/\u0000M(\d+)\u0000/g, (_, i) => box.math[i].tex).replace(/\u0000[A-Z]\d+\u0000/g, '').trim();

// ---------- 3. {% blocks %} ----------
/** Every {% … %} in a text. Read character by character, so quotes may hold %} and nothing can make it crawl. */
export function* tags(s) {
  for (let i = s.indexOf('{%'); i !== -1; i = s.indexOf('{%', i)) {
    let k = i + 2;
    for (; k < s.length && k - i < 8000; k++) {
      const c = s[k];
      if (c === '%' && s[k + 1] === '}') break;
      if ((c === '"' || c === "'") && /[=\s]/.test(s[k - 1])) { // a quoted value, if it closes on this line
        let e = k + 1; while (e < s.length && s[e] !== c && s[e] !== '\n') e += s[e] === '\\' ? 2 : 1;
        if (s[e] === c) k = e;
      }
    }
    if (s[k] !== '%' || s[k + 1] !== '}') { i += 2; continue; }
    yield { index: i, length: k + 2 - i, inner: s.slice(i + 2, k) };
    i = k + 2;
  }
}
function readTag(raw) {
  const body = raw.trim().replace(/\/$/, '').trim(), name = (body.match(/^[@\w/-]+/) || [''])[0], attrs = {};
  for (const m of body.slice(name.length).matchAll(/([\w-]+)\s*=\s*(?:"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)'|([^\s"']+))/g)) attrs[m[1]] = decode((m[2] ?? m[3] ?? m[4]).replace(/\\(["'\\])/g, '$1')).replace(/^<(.*)>$/, '$1');
  return { name, attrs, rest: body.slice(name.length).trim() };
}
const LONE = new Set(['doccard', 'include', 'math', 'icon']); // never have a closing tag
const LOOSE = new Set(['embed', 'file', 'content-ref', 'swagger', 'openapi', 'openapi-operation', 'openapi-schemas', 'openapi-webhook']); // sometimes don't
const HINT = { info: 'note', warning: 'caution', danger: 'danger', success: 'tip' };

function parse(s, warn) {
  const root = { name: '', attrs: {}, kids: [] }, stack = [root]; let at = 0;
  const add = (x) => stack[stack.length - 1].kids.push(x);
  const drop = () => { // the top block never closed: keep what was inside it
    const n = stack.pop(), kids = n.kids; n.kids = [];
    if (LOOSE.has(n.name) || n.name.startsWith('@')) add(n); else warn(`block "{% ${n.name} %}" was never closed, so only its content was kept`);
    kids.forEach(add);
  };
  for (const m of tags(s)) {
    add(s.slice(at, m.index)); at = m.index + m.length;
    const t = readTag(m.inner), pad = (s.slice(Math.max(0, m.index - 60), m.index).match(/(?:^|\n)([ \t]*)$/) || [])[1] || '';
    const end = t.name.match(/^(?:end|\/)(.+)$/);
    if (!end) { const n = { ...t, pad: pad.replace(/\t/g, '    ').length, kids: [] }; if (LONE.has(t.name) || !t.name || stack.length > 40) add(n); else stack.push(n); continue; }
    const i = stack.map((x) => x.name).lastIndexOf(end[1]);
    if (i < 1) { warn(`stray "{% ${t.name} %}" removed`); continue; }
    while (stack.length - 1 > i) drop();
    const n = stack.pop(); add(n);
  }
  add(s.slice(at));
  while (stack.length > 1) drop();
  return root;
}

function blocks(s, box, { warn, link }) {
  const plain = plainer(box);
  // GitBook's export sometimes puts a closing tag in the table's last row: | {% endtab %} |   |
  s = s.replace(/^\|\s*(\{%\s*end[\w-]+\s*%\})[\s|]*$/gm, '\n$1\n');
  const dedent = (t, n) => (!n ? t : t.split('\n').map((l) => l.replace(new RegExp(`^ {1,${n}}`), '')).join('\n').replace(/\u0000F(\d+)\u0000/g, (m, i) => { const b = box.blocks[i]; b.lines = b.lines.map((l) => l.replace(new RegExp(`^ {1,${n}}`), '')); b.pad = b.pad.slice(0, Math.max(0, b.pad.length - n)); return m; }));
  const block = (name, attrs, body) => `\n\n${OURS} ${name}${attrs} %}\n\n${body.trim() ? body.replace(/^\s*\n/, '').trimEnd() + '\n\n' : ''}${OURS} /${name} %}\n\n`;
  const card = (title, href, desc, image, more) => { const to = href && link(href); return `\n\n${OURS} doccard title="${q(title)}"${to ? ` href="${q(to)}"` : ''}${desc ? ` description="${q(desc)}"` : ''}${image && safeHref(image) ? ` image="${q(image)}"` : ''}${more ? ` %}\n\n${more}\n\n${OURS} /doccard %}` : ' /%}'}\n\n`; };
  const host = (u) => { try { return new URL(u).host; } catch { return u; } };
  const inside = (n) => dedent(n.kids.map(render).join(''), n.pad);
  const firstLink = (t) => { const m = t.match(/\[([^\]]*)\]\(([^)\s]{0,4000})\)/); return m && { text: plain(m[1]), href: m[2] }; };
  function render(n) {
    if (typeof n === 'string') return n.replace(/\{%/g, '{ %'); // an unfinished tag is just text
    const a = n.attrs;
    switch (n.name) {
      case 'hint': return block('aside', ` type="${HINT[a.style] || 'note'}"`, inside(n));
      case 'expandable': return block('expandable', ` title="${q(a.title)}"`, inside(n));
      case 'tabs': { const tabs = n.kids.filter((k) => k.name === 'tab'); return tabs.length ? block('tabs', '', tabs.map((t) => block('tabitem', ` label="${q(plain(t.attrs.title || 'Tab'))}"`, inside(t)).trim()).join('\n\n')) : inside(n); }
      case 'tab': return `\n\n**${plain(a.title || 'Tab')}**\n\n${inside(n)}\n\n`;
      case 'stepper': return block('steplist', '', n.kids.filter((k) => k.name === 'step').map((k) => {
        const [, title, body] = inside(k).trim().match(/^#{1,6}[ \t]+([^\n]+)\n?([\s\S]*)$/) || [null, '', inside(k)], id = (title.match(/\u0000H(\d+)\u0000/) || [])[1], t = plain(title);
        return block('step', t ? ` title="${q(t)}" id="${q(id ? box.ids[id] : slugify(t))}"` : '', body).trim();
      }).join('\n\n'));
      case 'step': return inside(n);
      case 'code': { const t = inside(n), f = t.match(/\u0000F(\d+)\u0000/); if (f && a.title) box.blocks[f[1]].title = a.title; return t; }
      case 'prompt': case 'updates': case 'cards': return inside(n);
      case 'columns': case 'column': return `\n\n${inside(n)}\n\n`;
      case 'content-ref': { const l = firstLink(inside(n)); return card((l && l.text) || a.url || 'Open', a.url || (l && l.href)); }
      case 'embed': { const u = (a.url || '').replace(/^<|>$/g, ''), cap = plain(inside(n)); return u ? card(cap || (/youtube\.com|youtu\.be/.test(u) ? 'Watch the video' : host(u)), u, u) : inside(n); }
      case 'file': { const u = a.src || '', cap = plain(inside(n)); let name = u.split('?')[0].split('/').pop(); try { name = decodeURIComponent(name); } catch {} return `\n\n📎 [${(cap || name || 'Download').replace(/[[\]]/g, '')}](${encHref(u)})\n\n`; }
      case 'update': return `\n\n## ${plain(a.date || 'Update')}\n\n${inside(n)}\n\n`;
      case 'cardgrid': return block('cardgrid', '', n.kids.filter((k) => k.name === 'doccard').map(render).map((x) => x.trim()).join('\n\n'));
      case 'doccard': return card(a.title, a.href, a.description, a.image, a.more);
      case 'swagger': case 'openapi': case 'openapi-operation': case 'openapi-schemas': case 'openapi-webhook': {
        warn('API reference block turned into a link (render it with starlight-openapi if you need it)');
        const l = firstLink(inside(n)), u = a.src || (l && l.href), what = [a.method && a.method.toUpperCase(), a.path].filter(Boolean).join(' ');
        return `\n\n${OURS} aside type="note" title="API reference" %}\n\n${what ? `\u0000I${box.inline.push(what.replace(/`/g, '')) - 1}\u0000\n\n` : ''}${u ? `[Open the API specification](${encHref(u)})` : 'See the original API reference.'}\n\n${OURS} /aside %}\n\n`;
      }
      case 'include': warn(`reusable block ${n.rest.slice(0, 80)} not found`); return '';
      default:
        if (n.name.startsWith('@') && (a.url || a.src)) return card(/github/.test(n.name) ? 'View the code on GitHub' : `Open on ${host(a.url || a.src)}`, a.url || a.src, a.url || a.src);
        warn(`unknown GitBook block "{% ${n.name || n.rest.slice(0, 30)} %}" removed, its content kept`);
        return inside(n);
    }
  }
  return parse(s, warn).kids.map(render).join('');
}

// ---------- frontmatter ----------
export function splitFront(md) {
  const m = md.match(/^---\n([\s\S]*?)\n---[ \t]*(?:\n|$)/), meta = {};
  if (!m) return { meta, body: md };
  const lines = m[1].split('\n');
  for (let i = 0; i < lines.length; i++) {
    const k = lines[i].match(/^([\w-]+):[ \t]*(.*)$/); if (!k) continue;
    let v = k[2].trim();
    if (/^[>|][-+]?$/.test(v) || (!v && /^[ \t]+[^\s-]/.test(lines[i + 1] || '') && !/^[ \t]+[\w-]+:/.test(lines[i + 1]))) { const more = []; while (i + 1 < lines.length && (/^[ \t]/.test(lines[i + 1]) || !lines[i + 1].trim())) more.push(lines[++i].trim()); v = more.join(' ').trim(); }
    else if (/^"/.test(v)) { while (!/[^\\]"$|^""$/.test(v) && i + 1 < lines.length && /^[ \t]/.test(lines[i + 1])) v += ' ' + lines[++i].trim(); v = v.replace(/^"|"$/g, '').replace(/\\(["\\])/g, '$1'); } else if (/^'/.test(v)) v = v.replace(/^'|'$/g, '').replace(/''/g, "'");
    meta[k[1]] = v;
  }
  return { meta, body: md.slice(m[0].length) };
}
// GitBook's .md export appends page-level boilerplate; drop it.
export const cleanExport = (md) => md.replace(/[\u0000\u0001]/g, '').replace(/\r\n?/g, '\n').replace(/^>\s*For the complete documentation index[^\n]*\n+/i, '').replace(/\n#{1,3} Agent Instructions\nThis documentation is published with GitBook[\s\S]*$/, '\n').replace(/&#x20;/g, ' ')
  .replace(/\n\[(Previous|Next)\]\([^)\n]*\)[ \t\n]*$/, '\n').replace(/\n[ \t]*Last updated \d+[^\n]*[ \t\n]*$/i, '\n').replace(/^(?:[ \t]*\n)+/, '');

/**
 * @param md   the page as GitBook exports it
 * @param o    title (fallback) · abouts (page descriptions, from llms.txt) · warn(msg) · link(href) → our address or null · picture(url) → {src, video} or null
 * @returns    { title, description, body }
 */
export async function convert(md, { title: fallback, abouts = new Set(), warn, link, picture }) {
  let { meta, body } = splitFront(cleanExport(md));
  let { s, box } = takeCode(body);
  const plain = plainer(box);
  s = s.replace(/^\s+/, '');
  let title = meta.title || fallback;
  const h1 = s.match(/^#[ \t]+([^\n]+)(?:\n|$)/);
  if (h1) { title = plain(h1[1]) || title; s = s.slice(h1[0].length); }
  // the page description opens the export as an ordinary paragraph; show it as the lead line again
  const first = s.trim().split(/\n[ \t]*\n/)[0], bare = (t) => plain(t).replace(/[`*_]/g, '').trim();
  let description = meta.description ? plain(meta.description) : '';
  if (!description && bare(first) && abouts.has(bare(first))) { description = bare(first); s = s.trim().slice(first.length); } else if (description && bare(first) === bare(description)) s = s.trim().slice(first.length);
  const linkOr = (h) => { if (/^(broken|internal):/i.test(h)) { warn('a link that is already dead on GitBook was removed, its text kept'); return null; } const safe = safeHref(unesc(h)), to = safe === null ? null : link(safe); if (safe === null) warn(`unsafe link removed: ${String(h).slice(0, 60)}`); return to; };
  // footnotes: a small number in the text, the notes at the end of the page
  const notes = []; s = s.replace(/^\[\^([^\]\n]{1,60})\]:[ \t]*([^\n]*(?:\n[ \t]+[^\n]+)*)/gm, (_, k, t) => { notes.push([k, t.replace(/\n[ \t]+/g, ' ').trim()]); return ''; });
  const num = (k) => { const i = notes.findIndex((x) => x[0] === k); return i < 0 ? '' : [...String(i + 1)].map((d) => SUP[d]).join(''); };
  if (notes.length) s = s.replace(/\[([^\]\n]{0,2000})\]\(#user-content-fn[^)\s]*\)/g, '$1').replace(/\[\^([^\]\n]{1,60})\]/g, (m, k) => num(k) || m).trimEnd() + `\n\n---\n\n${notes.map((x) => `${num(x[0])} ${x[1]}`).join('\n\n')}\n`;
  s = html(s, box, warn);
  s = blocks(s, box, { warn, link: linkOr });
  // links, inline and [ref]: style
  s = s.replace(/(\]\([^()\s]{1,4000}\))(?=\[[^\]\n]{1,300}\]\()/g, '$1 '); // buttons side by side
  s = s.replace(/(!?)\[((?:\\.|[^\]\\\n]|\n(?!\n)){0,2000}?)\]\(([^)\s]{0,4000})([ \t]+"[^"\n]*")?[ \t]*\)/g, (m, bang, t, h, tt) => { if (bang) return m; const to = linkOr(h); return to ? `[${t}](${to}${tt || ''})` : t; })
    .replace(/^([ \t]*\[(?!\^)[^\]\n]+\]:[ \t]*)<?(\S+?)>?(?=[ \t\n]|$)/gm, (m, pre, h) => { const to = linkOr(h); return to ? pre + to : ''; });
  s = s.replace(/<(https?:\/\/[^\s<>]{1,4000})>/g, (m, h) => { const to = linkOr(h); return to && !/^https?:/.test(to) ? `[${h.replace(/^https?:\/\//, '').replace(/[\[\]_*]/g, '\\$&')}](${to})` : m; });
  // pictures
  const found = new Map();
  for (const m of s.matchAll(/!\[[^\]]{0,2000}\]\(([^)\s]{1,4000})|\bimage="((?:\\.|[^"\\])*)"/g)) found.set(m[1] || m[2], null);
  for (const u of found.keys()) { const safe = safeHref(unesc(u)); found.set(u, safe === null ? null : await picture(safe)); }
  s = s.replace(/^([ \t]*)!\[([^\]]{0,2000})\]\(([^)\s]{1,4000})(?:[ \t]+"[^"\n]*")?\)[ \t]*$/gm, (m, pad, alt, u) => (found.get(u)?.video ? `\n\n${OURS} video src="${q(found.get(u).src)}"${alt ? ` title="${q(plain(alt))}"` : ''} /%}\n\n` : m))
    .replace(/!\[([^\]]{0,2000})\]\(([^)\s]{1,4000})(?:[ \t]+"[^"\n]*")?\)/g, (m, alt, u) => { const p = found.get(u); return !p ? '' : p.video ? `[▶ ${alt || 'video'}](${p.src})` : `![${alt}](${p.src})`; })
    .replace(/!\[[^\]]{0,2000}\]\(\s*\)/g, '').replace(/ image="((?:\\.|[^"\\])*)"/g, (_, u) => { const p = found.get(u); return p && !p.video ? ` image="${q(p.src)}"` : ''; });
  // headings with no text, and runs of blank lines
  let blank = 0;
  s = s.split('\n').filter((l) => !/^#{1,6}[ \t*]*$/.test(l)).filter((l) => { blank = l.trim() ? 0 : blank + 1; return blank < 2; }).join('\n').trim();
  // Whatever still looks like a tag here came from the page (or appeared when something between "{" and "%" was removed): it stays text.
  s = s.replace(/\{(?=%)/g, '{ ').replaceAll(OURS, '{%');
  // The same for code: a loose ` or \ right before it would undo its marks.
  s = s.replace(/\\([\s\S])|`/g, (m, c) => (m === '`' ? '\\`' : c === '\u0000' ? '\\\\\u0000' : m)).replace(/^((?:[ \t>]|[-*+][ \t]|\d{1,9}[.)][ \t])*)(?=~{3})/gm, '$1\\');
  return { title: unesc(title || 'Untitled'), description: unesc(description), body: putBack(s, box) + '\n' };
}
