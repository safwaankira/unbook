// Every download goes through here. The site being converted is untrusted: it must not be able to make Unbook
// call addresses on your own network, download for ever, or put a script on your docs domain.
import dns from 'node:dns/promises';
import net from 'node:net';

const blocked = new net.BlockList();
for (const [a, n] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 4], ['240.0.0.0', 4]]) blocked.addSubnet(a, n, 'ipv4');
for (const [a, n] of [['::', 127], ['64:ff9b::', 96], ['64:ff9b:1::', 48], ['100::', 64], ['2002::', 16], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8]]) blocked.addSubnet(a, n, 'ipv6');
export function isPrivate(ip) {
  const v = net.isIP(ip); if (!v) return false;
  return blocked.check(ip, v === 6 ? 'ipv6' : 'ipv4'); // an IPv4 address written as IPv6 is checked as IPv4
}

let home = null; // the origin you asked for yourself; it may be a local address
export const setHome = (url) => { home = new URL(url).origin; };
/** Throws unless the address is an ordinary public web address (or the site you named). */
export async function assertPublic(u) {
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error(`not a web address: ${u.protocol}`);
  if (u.origin === home) return;
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (isPrivate(host) || /(^|\.)(localhost|local|internal|home\.arpa)\.?$/i.test(host) || (!net.isIP(host) && !host.includes('.'))) throw new Refused(host);
  if (net.isIP(host)) return;
  let ips = []; try { ips = await dns.lookup(host, { all: true }); } catch { return; } // no DNS here (behind a proxy, say): the request itself decides
  if (ips.some((x) => isPrivate(x.address))) throw new Refused(host);
}
class Refused extends Error { constructor(host) { super(`${host} is a private address, so it was not opened`); this.final = true; } }
export class TooBig extends Error { constructor(bytes) { super(`larger than ${(bytes / 1048576).toFixed(0)} MB`); this.final = true; this.tooBig = true; } }

const sleep = (ms) => new Promise((s) => setTimeout(s, ms));
/**
 * Fetch with hand-followed redirects, a time limit and a size limit.
 * @returns null on 404/410, else { url, type, buf } (buf is empty with head: true)
 */
export async function load(url, { accept = '*/*', max = 2 * 1048576, seconds = 60, head = false, stay = null, tries = 4 } = {}) {
  for (let i = 0; ; i++) {
    let wait = 800 * 2 ** i;
    try {
      const signal = AbortSignal.timeout(seconds * 1000);
      let at = new URL(url), r;
      for (let hop = 0; ; hop++) {
        await assertPublic(at);
        r = await fetch(at, { headers: { 'user-agent': 'unbook/0.4 (+https://github.com/safwaankira/unbook)', accept }, redirect: 'manual', signal });
        const to = r.status >= 300 && r.status < 400 && r.headers.get('location');
        if (!to) break;
        await r.body?.cancel();
        if (hop >= 6) throw Object.assign(new Error('too many redirects'), { final: true });
        at = new URL(to, at);
        if (stay && at.origin !== stay) return { away: at.href };
      }
      if (r.status === 404 || r.status === 410) { await r.body?.cancel(); return null; }
      if (!r.ok) {
        await r.body?.cancel();
        const later = r.headers.get('retry-after');
        if (later) wait = Math.min(60000, Math.max(500, /^\d+$/.test(later) ? later * 1000 : new Date(later) - Date.now() || 0));
        throw Object.assign(new Error(`HTTP ${r.status}`), { final: r.status < 500 && r.status !== 429 && r.status !== 408, status: r.status });
      }
      const type = (r.headers.get('content-type') || '').toLowerCase(), limit = typeof max === 'function' ? max(type) : max;
      if (head) { await r.body?.cancel(); return { url: at.href, type, buf: Buffer.alloc(0) }; }
      if (+r.headers.get('content-length') > limit) { await r.body?.cancel(); throw new TooBig(limit); }
      const parts = []; let size = 0;
      for await (const c of r.body || []) { size += c.length; if (size > limit) throw new TooBig(limit); parts.push(c); }
      return { url: at.href, type, buf: Buffer.concat(parts) };
    } catch (e) {
      if (e.final || i >= tries - 1) throw Object.assign(new Error(`${url}: ${e.name === 'TimeoutError' ? `no full answer in ${seconds} s` : e.cause?.code || e.message}`), { tooBig: e.tooBig, status: e.status });
      await sleep(wait);
    }
  }
}
export const text = async (url, o = {}) => { const r = await load(url, { accept: 'text/markdown, text/plain, */*', ...o }); return r && r.buf.toString('utf8'); };

/** What a picture really is, from its first bytes. Never trusts the name or the header. */
export function pictureType(buf) {
  const s = buf.subarray(0, 16).toString('latin1');
  if (s.startsWith('\x89PNG')) return '.png';
  if (s.startsWith('\xff\xd8\xff')) return '.jpg';
  if (s.startsWith('GIF8')) return '.gif';
  if (s.startsWith('RIFF') && s.slice(8, 12) === 'WEBP') return '.webp';
  if (s.slice(4, 12) === 'ftypavif' || s.slice(4, 12) === 'ftypavis') return '.avif';
  if (s.startsWith('\0\0\x01\0')) return '.ico';
  if (s.startsWith('BM')) return '.bmp';
  if (/^(?:\ufeff|\s|<\?xml[^>]*>|<!--[\s\S]{0,2000}?-->|<!DOCTYPE svg[^>[]*(?:\[[^\]]*\])?[^>]*>)*<svg[\s>]/i.test(buf.subarray(0, 6000).toString('utf8'))) return '.svg';
  return null;
}
/**
 * SVG files can carry scripts, which would run on the docs domain if someone opened the file itself.
 * Takes the usual ones out, then looks again as a browser would. Returns null when anything is left that could run.
 */
export function cleanSvg(buf) {
  let s = buf.toString('utf8'), before;
  // older Illustrator files keep their namespaces in the DOCTYPE: write them out before it goes
  const names = new Map([...(s.match(/<!DOCTYPE[^>[]*\[([\s\S]*?)\]\s*>/i)?.[1] || '').matchAll(/<!ENTITY\s+([\w.-]+)\s+(?:"([^"&<%]{0,300})"|'([^'&<%]{0,300})')\s*>/g)].map((m) => [m[1], m[2] ?? m[3]]));
  if (names.size) s = s.replace(/&([\w.-]+);/g, (m, n) => (names.has(n) ? names.get(n) : m));
  do { before = s; s = s.replace(/<!DOCTYPE[^>[]*(?:\[[\s\S]*?\]\s*)?>/gi, '').replace(/<\?(?!xml\s)[\s\S]*?\?>/gi, '').replace(/<(script|iframe|object|embed)\b[\s\S]*?(?:<\/\1\s*>|\/>|$)/gi, '').replace(/[\s/]on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, ' '); } while (s !== before);
  const seen = s.replace(/&#x([0-9a-f]{1,6});?/gi, (_, h) => char(parseInt(h, 16))).replace(/&#(\d{1,7});?/g, (_, d) => char(+d)).replace(/&(?:tab|newline|colon);/gi, (m) => (/colon/i.test(m) ? ':' : ''));
  const runs = /<\s*(?:[^\s<>/:]+:)?(?:script|iframe|object|embed|handler|listener|foreignObject|audio|video|link|meta|base|form|body|html)[\s/>]/i.test(seen)
    || /[\s/"']on[a-z]+\s*=/i.test(seen) || /(?:java|vb|live)script:|data:(?!image\/(?:png|jpe?g|gif|webp)|font\/|application\/(?:x-)?font)/i.test(seen.replace(/[\u0000-\u0020\u007f-\u00a0]+/g, ''))
    || /&(?!(?:amp|lt|gt|quot|apos|nbsp|#\w+);)[\w.-]+;/.test(s) || /<!ENTITY|<!\[CDATA\[(?![^\]<]*\]\]>)/i.test(seen) || /<\?xml[^>]*encoding\s*=\s*["'](?!utf-?8|us-ascii|iso-8859-1|windows-125)/i.test(seen);
  return runs ? null : Buffer.from(s);
}
const char = (n) => (n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : '');
// Files that a browser would run as part of the docs site
export const RUNS = /\.(html?|xhtml|shtml|xht|svgz?|xml|xslt?|js|mjs|cjs|css|swf|php|wasm|webmanifest)$/i;
