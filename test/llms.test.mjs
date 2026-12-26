import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { toMarkdown, writeLlms } from '../template/llms.mjs';

test('Markdoc tags become Markdown, code stays untouched', () => {
  const md = toMarkdown(`{% aside type="caution" title="Mind the 5% fee" %}

Read [this](/fees/).

{% /aside %}

{% tabs %}

{% tabitem label="npm" %}

\`\`\`sh {% title="Install" %}
npm i {% keep %} [x](/raw/)
\`\`\`

{% /tabitem %}

{% /tabs %}

{% linkcard title="Say \\"hi\\"" href="/hi/" description="100% free" /%}

Use \`{% aside %}\` and \`[a](/b)\`.
`, (u) => 'https://d.io' + u);
  assert.match(md, /\*\*Mind the 5% fee\*\*/);
  assert.match(md, /\[this\]\(https:\/\/d\.io\/fees\/\)/);
  assert.match(md, /\*\*npm\*\*/);
  assert.match(md, /\*\*Install\*\*\n\n```sh\nnpm i \{% keep %\} \[x\]\(\/raw\/\)\n```/);
  assert.match(md, /- \[Say "hi"\]\(https:\/\/d\.io\/hi\/\): 100% free/);
  assert.match(md, /`\{% aside %\}` and `\[a\]\(\/b\)`/);
  assert.doesNotMatch(md, /tabs %\}|\/aside/);
});

test('llms.txt follows the sidebar and lists every page once', () => {
  const t = fs.mkdtempSync(path.join(os.tmpdir(), 'llms-')), docs = path.join(t, 'docs'), dist = path.join(t, 'dist');
  const page = (p, title, extra = '') => { const f = path.join(docs, p); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, `---\ntitle: "${title}"\n${extra}---\nBody of ${title}\n`); };
  page('index.mdoc', 'Home'); page('guide/start.mdoc', 'Start', 'description: "Begin"\n'); page('guide/next.md', 'Next'); page('hidden.mdoc', 'Hidden'); page('wip.mdoc', 'WIP', 'draft: true\n');
  const sidebar = [{ label: 'Home', link: '/' }, { label: 'Guide', items: [{ label: 'Next', link: '/guide/next/' }, { label: 'S', link: '/guide/start/' }, { label: 'again', link: '/guide/next/' }, { label: 'ext', link: 'https://x.io' }] }];
  assert.equal(writeLlms({ docs, dist, site: 'https://d.io', title: 'D', sidebar }), 4);
  const txt = fs.readFileSync(path.join(dist, 'llms.txt'), 'utf8');
  assert.deepEqual([...txt.matchAll(/\]\((\S+)\)/g)].map((m) => m[1]), ['https://d.io/index.md', 'https://d.io/guide/next.md', 'https://d.io/guide/start.md', 'https://d.io/hidden.md']);
  assert.match(txt, /start\.md\): Begin/); assert.doesNotMatch(txt, /WIP/);
  assert.match(fs.readFileSync(path.join(dist, 'guide/start.md'), 'utf8'), /^# Start\n\nBody of Start\n$/);
});

test('code blocks survive in every shape', () => {
  const abs = (u) => 'https://d.io' + u;
  const same = (src) => assert.equal(toMarkdown(src, abs), src);
  same('```js\nconst a = 1;\n\n\n\nconst b = 2;\n```\n'); // blank lines kept
  same('```json\n```\n\nProse.\n\n```\n{% aside type="tip" %}\nGET [item](/api/v1)\n{% /aside %}\n```\n'); // empty block first
  same('```sh\necho "{% aside %}" [x](/raw/)\n````\n\nAfter.\n'); // closed by a longer fence
  same('````md\n```js\n{% aside %}\n```\n````\n'); // fence inside a fence
  same('> ```js\n> const s = "{% aside %}"; // [x](/raw/)\n> ```\n');
  same('1. Run it\n\n   ```sh\n   a {% b %}\n   ```\n');
  same('```md\n> ```\n{% aside %}\n[a](/b)\n```\n');
  same('```md\n    ```\n{% aside %}\n```\n');
  same('~~~\n```\n{% x %}\n~~~\n');
  same('Open [y](https://a.b)\n\n```\nnever closed {% aside %}\n');
  assert.equal(toMarkdown('```sh {% title="Save 50% now" %}\nx\n```\n', abs), '**Save 50% now**\n\n```sh\nx\n```\n');
});
