// Old GitBook addresses → new pages, for Netlify, Cloudflare Pages and Vercel.
// The new site drops the base path (docs.x.fi/moonwell/fees → docs.x.fi/fees), so usually one wildcard rule does it.
const dec = (p) => { try { return decodeURIComponent(p); } catch { return p; } };
// Encode what needs it and leave what is encoded already alone: /x%3Ay stays /x%3Ay
export const enc = (p) => p.replace(/%[0-9a-f]{2}|[^%]+|%/gi, (t) => (t === '%' ? '%25' : t[0] === '%' ? t.toUpperCase() : encodeURI(t).replace(/[?#]/g, encodeURIComponent)));
const same = (a, b) => a === b || dec(a) === dec(b);
const slash = (p) => p.replace(/\/*$/, '/');

/**
 * @param bp     base path of the old docs, "" or "/moonwell"
 * @param pairs  [{ from: old path, to: new path or a full address }]
 * @param pages  every new address, "/", "/fees/" …
 */
export function plan(bp, pairs, pages) {
  bp = dec(bp).replace(/\/+$/, '');
  const live = new Set(pages.map((p) => slash(dec(p)))), warnings = [], exact = [], seen = new Set();
  // A new address inside the old base path (/docs/docs/intro → /docs/intro/) would be caught by the wildcard too.
  const clash = !!bp && [...live].some((p) => p === bp + '/' || p.startsWith(bp + '/'));
  const wild = (p) => (bp && !clash && (p === bp || p.startsWith(bp + '/')) ? slash(p.slice(bp.length) || '/') : slash(p));
  for (const x of pairs) {
    const from = x.from.replace(/\/+$/, '') || '/', key = dec(from), out = /^https?:/i.test(x.to), to = out ? x.to : slash(x.to);
    if (seen.has(key) || (!out && wild(key) === dec(to))) continue; // the address stays the same, or the wildcard covers it
    seen.add(key);
    if (live.has(slash(key))) { warnings.push(`old address ${from} cannot redirect to ${to}: a page of the new site has that address`); continue; }
    exact.push({ from: enc(from), to: out ? to : enc(to) });
  }
  const rules = [...exact, ...(bp && !clash ? [{ from: enc(bp), to: '/' }, { from: enc(bp) + '/*', to: '/:splat', wild: enc(bp) }] : [])];
  if (rules.length > 900) warnings.push(`${rules.length} redirect rules: check your host's limit (Vercel allows 1,024 and Cloudflare Pages 2,000)`);
  return { rules, warnings, clash };
}
/** Follow the rules the way a browser would. Returns the final path, a full address, or null for a loop. */
export function follow(rules, path) {
  for (let i = 0; i < 10; i++) {
    const p = enc(path).replace(/\/+$/, '') || '/', r = rules.find((x) => (x.wild ? p.startsWith(x.wild + '/') : same(x.from, p)));
    if (!r) return dec(path);
    path = r.wild ? p.slice(r.wild.length) + '/' : r.to;
    if (/^https?:/i.test(path)) return path;
  }
  return null;
}
export function files(rules) {
  const mark = (p) => p.replace(/:/g, '%3A').replace(/\*/g, '%2A'); // ":" and "*" are wildcards in _redirects
  const v = (p) => p.replace(/[:*+?(){}\[\]\\]/g, '\\$&');
  const lines = rules.flatMap((r) => (r.wild ? [`${mark(r.wild)}/*  /:splat  301`] : [`${mark(r.from)}  ${r.to}  301`, `${mark(r.from)}/  ${r.to}  301`]));
  // Vercel adds the trailing slash first, so each address is matched with and without it
  const vercel = rules.flatMap((r) => (r.wild ? [{ source: `${v(r.wild)}/:path(.*)`, destination: '/:path', statusCode: 301 }] : [{ source: v(r.from) + '/', destination: r.to, statusCode: 301 }, { source: v(r.from), destination: r.to, statusCode: 301 }]));
  return { netlify: lines.length ? ['# Old GitBook URLs → new pages (Netlify + Cloudflare Pages)', ...lines].join('\n') + '\n' : '', vercel };
}
