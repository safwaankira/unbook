import test from 'node:test';
import assert from 'node:assert/strict';
import { convert, safeHref, tags } from '../convert.mjs';
import { plan, follow, files } from '../redirects.mjs';
import { isPrivate, pictureType, cleanSvg } from '../net.mjs';

const Markdoc = await import('@markdoc/markdoc').then((m) => m.default, () => null);
const go = async (md, o = {}) => { const warnings = []; const r = await convert(md, { title: 'T', warn: (m) => warnings.push(m), link: (h) => h, picture: async (u) => ({ src: u }), ...o }); return { ...r, warnings }; };
const has = async (md, ...want) => { const r = await go(md); for (const w of want) assert.ok(typeof w === 'string' ? r.body.includes(w) : w.test(r.body), `wanted ${w}\nin:\n${r.body}`); return r; };

test('text and code keep every character', async () => {
  await has('Run `cast send <poolAddress> --rpc-url <url>` with `List<u8>` and \\<project-id>.', '`cast send <poolAddress> --rpc-url <url>`', '`List<u8>`', '\\<project-id>');
  await has('10<sup>18</sup> wei, H<sub>2</sub>O, x<sup>a+b</sup>', '10¹⁸ wei', 'H₂O', 'xᵃ⁺ᵇ');
  await has('<pre class="language-solidity"><code class="lang-solidity">/** @notice hi */\n<strong>uint x = 2**18;</strong>\nmapping(address =&gt; uint) m;\n</code></pre>', '```solidity\n/** @notice hi */\nuint x = 2**18;\nmapping(address => uint) m;\n```');
  await has('```sh\n#\n\n\n\necho 1\n```', '```sh\n#\n\n\n\necho 1\n```');
  await has('1. Do it\n\n   ```html\n   <p>Hello <br> <password></p>\n   ![x](y.png) [a](/b)\n   ```\n', '<p>Hello <br> <password></p>', '![x](y.png) [a](/b)');
  await has('Use ``a`b`` and `a``b`.', '``a`b``', '`a` `b`');
  await has('Array\\<uint> if a < b and c > d.', 'a < b and c > d');
});
test('GitBook blocks: any attributes, any nesting, always closed', async () => {
  const { body } = await has('{% tabs %}\n{% tab title="Windows" icon="windows" %}\nA\n\n{% hint style="warning" icon="x" %}\n50%\n{% endhint %}\n{% endtab %}\n{% tab title="100% %} odd" %}\nB\n{% endtab %}\n{% endtabs %}', '{% tabitem label="Windows" %}', '{% tabitem label="100% %} odd" %}', '{% aside type="caution" %}');
  assert.equal((body.match(/\{% \/tabitem %\}/g) || []).length, 2);
  assert.doesNotMatch((await go('{% columns %}\n{% column width="50%" %}\nLeft\n{% endcolumn %}\n{% column %}\nRight\n{% endcolumn %}\n{% endcolumns %}')).body, /\{%/);
  await has('{% code title="Save 50% now" overflow="wrap" lineNumbers="true" %}\n```js\nx\n```\n{% endcode %}', '```js {% title="Save 50% now" %}\nx\n```');
  await has('{% stepper %}\n{% step %}\n## Pick <a href="#pick-it" id="pick-it"></a>\n\nx\n{% endstep %}\n{% step %}\nno heading\n{% endstep %}\n{% endstepper %}', '{% step title="Pick" id="pick-it" %}', /\{% step %\}\s+no heading/);
  await has('<details>\n<summary>Outer</summary>\n\nA\n\n<details>\n<summary>Inner `<b>`</summary>\n\nB\n\n</details>\n\nC\n\n</details>\n\nD', /title="Outer" %\}\s+A\s+\{% expandable title="Inner <b>" %\}\s+B\s+\{% \/expandable %\}\s+C\s+\{% \/expandable %\}\s+D/);
  const open = await has('{% hint style="info" %}\nnever closed', 'never closed'); assert.doesNotMatch(open.body, /\{%/); assert.match(open.warnings.join(), /never closed/);
  await has('- item\n\n  {% hint style="info" %}\n  in a list\n\n  ```js\n  a\n  ```\n  {% endhint %}', /\{% aside type="note" %\}\n\nin a list\n\n```js\na\n```/);
});
test('tags a page brings along never reach the build', async () => {
  for (const t of ['{% partial file="../../secret.env" variables={a: "%"} /%}', '{% if $x %}a{% /if %}', '{% $user.name %}', '{% linkbutton href="javascript:alert(3)" %}x{% /linkbutton %}', '{% partial\nfile="x" /%}', '{% doccard title="x" href="javascript:alert(1)" %}', '{%%}', '{% "a" %}'])
    assert.doesNotMatch((await go(`Hi ${t} there`)).body, /partial|\$|javascript|linkbutton|\{% *(if|"|%)/, t);
  await has('Use `{% partial file="x" %}` here', '`{% partial file="x" %}`');
});
test('unsafe links are dropped, the words stay', async () => {
  for (const h of ['javascript:alert(1)', ' JaVaScRiPt:alert(1)', 'java\nscript:alert(1)', 'data:text/html,x', 'vbscript:x', 'file:///etc/passwd', '&#106;avascript:x']) assert.equal(safeHref(h), null, h);
  for (const h of ['https://a.b', 'mailto:a@b.c', '/x', '#y', 'a/b.md', '../x']) assert.equal(safeHref(h), h);
  const r = await go('[one](javascript:alert%281%29) {% embed url="javascript:alert(document.domain)//x.png" %}\n\n{% content-ref url="javascript:alert(2)" %}\n[Save 50% now](javascript:alert(2))\n{% endcontent-ref %}\n\n<a href="javascript:x">two</a>\n\n[r]: javascript:alert(4)\n');
  assert.doesNotMatch(r.body, /javascript:(?!alert\(document)|href="javascript/); assert.match(r.body, /one/); assert.match(r.body, /two/); assert.match(r.body, /Save 50% now/);
});
test('cards, tables, pictures, headings, maths, descriptions', async () => {
  const cards = await has('<table data-view="cards"><thead><tr><th></th><th></th><th data-hidden data-card-cover data-type="files"></th><th data-hidden data-card-target data-type="content-ref"></th></tr></thead><tbody><tr><td><strong>Start</strong></td><td>Go <a href="/x">there</a></td><td><a href="plain.png">plain.png</a></td><td><a href="start.md">start.md</a></td></tr></tbody></table>', '{% doccard title="Start" href="start.md" description="Go there" image="plain.png" /%}');
  assert.doesNotMatch(cards.body, /description="[^"]*png/);
  await has('<table><thead><tr><th>A</th><th>B</th></tr></thead><tbody><tr><td><ul><li>alpha</li><li>beta</li></ul></td><td><img src="p.png" alt="pic"> <code>a|b</code></td></tr></tbody></table>', '| alpha • beta | ![pic](p.png) `a\\|b` |');
  await has('![x](<.gitbook/assets/image (1).png>)\n\n<figure><img src=".gitbook/assets/image (1).png" alt=""><figcaption>Cap</figcaption></figure>', '![x](.gitbook/assets/image%20%281%29.png)', '![Cap](.gitbook/assets/image%20%281%29.png)', '*Cap*');
  await has('## Setup <a href="#custom-setup" id="custom-setup"></a>\n\nx', '## Setup {% id="custom-setup" %}');
  await has('Inline $$a_b \\le "c"$$ and\n\n$$\n\\frac{1}{2}\n$$\n', '{% math tex="a_b \\\\le \\"c\\"" /%}', '{% mathblock tex="\\\\frac{1}{2}" /%}');
  assert.equal((await go('---\ndescription: >-\n  A long text\n  on two lines.\nicon: x\n---\n\n# Title\n\nBody')).description, 'A long text on two lines.');
  assert.deepEqual(await go('---\ndescription: "Say \\"hi\\""\n---\n# `Code` & more\n\nBody').then((r) => [r.title, r.description]), ['Code & more', 'Say "hi"']);
});
test('footnotes and addresses in <brackets>', async () => {
  await has('See [the folders](#user-content-fn-1)[^1] now.\n\n[^1]: Made by Foundry.\n', 'See the folders¹ now.', '¹ Made by Foundry.');
  await has('{% @github-files/github-code-block url="<https://github.com/a/b>" %}', 'href="https://github.com/a/b"');
});
test('a code block in a table cell stays in its cell', async () => {
  await has('<table><tr><th>A</th></tr><tr><td><p></p><p>Use:</p><pre><code>{\n  "a": 1\n}\n</code></pre></td></tr></table>', '| Use:', '`{ "a": 1 }` |');
});
test('icons, buttons, escaped formulas and cards with several links', async () => {
  const r = await has('<table data-view="cards"><tr><td><h4><i class="fa-code">:code:</i></h4></td><td><h4>With code</h4></td><td>Sync.</td><td><a href="/a">A</a></td><td><a href="/b">B</a></td></tr></table>', '{% doccard title="With code" href="/a" description="Sync." %}', '[A](/a) · [B](/b)', '{% /doccard %}');
  assert.ok(!r || !String(r.body || r).includes(':code:'));
  await has('[A](/a)[B](/b)', '[A](/a) [B](/b)');
  await has('<button data-action="ask">Ask</button>\n\n$$\\sum\\_{i} x \\* \\text{a\\_b}$$', 'sum_{i} x * ', 'a\\\\_b');
});
test('a removed link or picture cannot leave a live tag behind', async () => {
  for (const t of ['{![x](javascript:x)% partial file="../../../../secret.env" /%}', '[{](javascript:x)% partial file="s" /%}', '{[](javascript:x)% partial file="s" /%}', '{&#1;% partial file="s" /%}', '{{%%{% partial file="s" /%}'])
    assert.doesNotMatch((await go(t)).body, /\{%/, t);
});
test('stray backticks, bars in formulas, nested lists', async () => {
  await has('- Press ` to open\n- Run `foo` now\n- Then `bar`.', '- Run `foo` now\n- Then `bar`.');
  await has('| A | B |\n| --- | --- |\n| $$|x|$$ | 1 |', 'vert x', ' | 1 |');
  await has('<ul><li><p>One</p><ol><li>Two</li><li>Three</li></ol></li><li>Four</li></ul>', '- One', '\n  1. Two', '\n  2. Three', '\n- Four');
});
test('code put back in place cannot leave a live tag behind', { skip: !Markdoc && 'Markdoc is not installed' }, async () => {
  const P = '{% partial file="../../../../secret.env" /%}', bodies = [`- a\n- ~~~\n  x\n\n${P}\n\n~~~\n\nend`, `a \\<!-- -->\`${P}\``, `\\![](javascript:x)\`${P}\``, `\\\\\`${P}\``, `{% hint style="info" %}\n  - ~~~\n${P}\n  ~~~\n{% endhint %}`, `<p>~~~</p>\n\n\`\`\`\n~~~\n${P}\n\`\`\``, `> ~~~\n> a\n${P}\n> ~~~`, `\`<!-- -->\`${P}\``, `1. x\n\n   ~~~\n${P}\n   ~~~`, `~~~\n\`\`\`\n${P}\n~~~`];
  for (const b of bodies) { const out = (await go(b)).body; for (const n of Markdoc.parse(new Markdoc.Tokenizer({ allowComments: true }).tokenize(out)).walk()) assert.ok(n.type !== 'tag' || n.tag !== 'partial', `${b}\n---\n${out}`); }
});
test('SVG: anything that could still run is refused', () => {
  const bad = ['<x:script>alert(1)</x:script>', '<a href="&#106;avascript:alert(1)"/>', '<a href="java&#9;script:alert(1)"/>', '<foreignObject><p/></foreignObject>', '<animate attributeName="href" to="javascript:alert(1)"/>'];
  const old = String(cleanSvg(Buffer.from('<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.0//EN" "x" [\n<!ENTITY ns_svg "http://www.w3.org/2000/svg">\n]>\n<svg xmlns="&ns_svg;"><path d="M0 0"/></svg>')));
  assert.match(old, /xmlns="http:\/\/www.w3.org\/2000\/svg"/); assert.doesNotMatch(old, /ENTITY/);
  for (const b of bad) assert.equal(cleanSvg(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" xmlns:x="http://www.w3.org/2000/svg">${b}</svg>`)), null, b);
  assert.match(String(cleanSvg(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><style>.a{fill:red}</style><path class="a" d="M0 0"/><title>On = off</title></svg>'))), /path/);
});
test('addresses with encoded signs keep them', () => {
  const p = plan('/docs', [{ from: '/docs/x%3Ay', to: '/new/' }, { from: '/docs/a%2Cb', to: '/ab/' }], ['/', '/new/', '/ab/']);
  assert.ok(p.rules.some((r) => r.from === '/docs/x%3Ay')); assert.match(files(p.rules).netlify, /^\/docs\/a%2Cb {2}/m); assert.equal(follow(p.rules, '/docs/x%3Ay'), '/new/');
});
test('odd pages finish quickly', async () => {
  const t = Date.now();
  for (const md of ['#' + ' '.repeat(60000) + 'x', '<table>'.repeat(40000), '{% '.repeat(40000), '`'.repeat(30000) + 'a', '`a``b```'.repeat(8000), '[a]('.repeat(30000), '<details>'.repeat(5000), '![a'.repeat(30000), '<a '.repeat(40000), '$$a'.repeat(20000), '{% hint style="'.repeat(20000), '**'.repeat(30000), '<!--'.repeat(30000), '\n'.repeat(100000)]) { const s = Date.now(); await go('# T\n\n' + md); assert.ok(Date.now() - s < 4000, `${md.slice(0, 12)} took ${Date.now() - s} ms`); }
  assert.ok(Date.now() - t < 20000);
  assert.equal([...tags('{% a "x %} y" %} {% b')].length, 1);
});
test('redirects never loop and never hide a page', () => {
  const check = (bp, pairs, pages) => { const p = plan(bp, pairs, pages); for (const x of pages) assert.equal(follow(p.rules, x), decodeURI(x), `${x} must stay where it is`); return p; };
  assert.deepEqual(check('', [{ from: '/caf%C3%A9', to: '/café/' }, { from: '/v1.2', to: '/v12/' }], ['/', '/café/', '/v12/']).rules, [{ from: '/v1.2', to: '/v12/' }]);
  const jp = check('/docs', [{ from: '/docs/%E6%97%A5.1', to: '/日1/' }, { from: '/docs/a', to: '/a/' }], ['/', '/日1/', '/a/']);
  assert.equal(follow(jp.rules, '/docs/%E6%97%A5.1'), '/日1/'); assert.equal(follow(jp.rules, '/docs/a/'), '/a/'); assert.equal(follow(jp.rules, '/docs'), '/'); assert.match(files(jp.rules).netlify, /\/%E6%97%A51\/ {2}301/);
  const clash = check('/docs', [{ from: '/docs', to: '/' }, { from: '/docs/docs', to: '/docs/' }, { from: '/docs/docs/intro', to: '/docs/intro/' }, { from: '/docs/fees', to: '/fees/' }], ['/', '/docs/', '/docs/intro/', '/fees/']);
  assert.equal(follow(clash.rules, '/docs/docs/intro'), '/docs/intro/'); assert.equal(follow(clash.rules, '/docs/fees'), '/fees/'); assert.match(clash.warnings.join(), /old address \/docs /);
  assert.equal(files([{ from: '/c++', to: '/c/' }]).vercel[0].source, '/c\\+\\+/');
});
test('downloads: private addresses, file types, scripts in SVG', () => {
  for (const ip of ['127.0.0.1', '10.1.1.1', '169.254.169.254', '192.168.0.1', '100.64.0.1', '0.0.0.0', '::1', '::', 'fe80::1', 'fd00::1', '::ffff:127.0.0.1', '::ffff:10.0.0.1']) assert.ok(isPrivate(ip), ip);
  for (const ip of ['1.1.1.1', '172.32.0.1', '2606:4700::1111']) assert.ok(!isPrivate(ip), ip);
  assert.equal(pictureType(Buffer.from('<html><script>x</script>')), null); assert.equal(pictureType(Buffer.from('<?xml version="1.0"?>\n<!-- hi -->\n<svg xmlns="x"/>')), '.svg'); assert.equal(pictureType(Buffer.from('SECRET-CREDS')), null);
  assert.doesNotMatch(String(cleanSvg(Buffer.from('<svg onload="x()"><scr<script></script>ipt>alert(1)</script><a href="javascript:x"><g/onclick=y /></a></svg>'))), /script|onload|onclick/i);
});
