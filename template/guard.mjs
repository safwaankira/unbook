// Markdoc's {% partial %} puts another file into a page. Docs that came from somewhere else must not use it to
// publish files that aren't docs, so the build stops when one points outside src/.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Markdoc from '@markdoc/markdoc';

const pages = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? pages(path.join(d, e.name)) : /\.mdoc$/.test(e.name) ? [path.join(d, e.name)] : []));

export function check(root) {
  const src = path.join(root, 'src'), tokenizer = new Markdoc.Tokenizer({ allowComments: true });
  for (const f of pages(src)) {
    const text = fs.readFileSync(f, 'utf8'); if (!/partial/.test(text)) continue;
    for (const node of Markdoc.parse(tokenizer.tokenize(text)).walk()) {
      if (node.type !== 'tag' || node.tag !== 'partial') continue;
      const to = String(node.attributes.file || '');
      if (!/^\.\.?\//.test(to) || !path.resolve(path.dirname(f), to).startsWith(src + path.sep)) throw new Error(`**${path.relative(root, f).split(path.sep).join('/')}** contains invalid content: {% partial %} points outside src/`);
    }
  }
}
export default () => ({ name: 'unbook-guard', hooks: { 'astro:config:setup': ({ config }) => check(fileURLToPath(config.root)) } });
