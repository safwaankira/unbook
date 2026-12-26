[![Unbook: Leave GitBook. Keep your docs. A sample docs site split by a slider: before, with a “Powered by GitBook” badge, and after, without it](docs/header.png)](https://safwaankira.github.io/unbook/)

# Unbook

**Leave GitBook. Keep your docs.** Unbook turns any public GitBook site into a self-hosted [Starlight](https://starlight.astro.build) (Astro) docs site in one command: static files you own, with search, dark mode, your own look, and your old page addresses redirected.

**[See it before and after →](https://safwaankira.github.io/unbook/)**

```bash
npx github:safwaankira/unbook https://docs.yourproject.xyz --build
```

```
✓ Copied logo, favicon, colours, header links from the GitBook site
✓ Found 73 pages on https://whitepaper.virtuals.io (via llms.txt)
✓ Converted 110 pages (37 hidden from the menu but linked), self-hosted 156 images
✓ Mapped 114 old GitBook URLs, 5 with a rule of their own for Vercel, Netlify and Cloudflare
✓ Wrote whitepaper-docs in 17.3s (17 items to review in MIGRATION_REPORT.md)
✓ Dependencies ready
✓ Built the static site in 5.1s (dist/)
✓ llms.txt for AI agents: 73/73 pages available as Markdown
✓ Old URLs: 114/114 end on a built page
✓ Link check: pages: 111  internal links/images checked: 6979  broken: 0  headings not found: 5  still pointing at GitBook: 7
```

(Virtuals Protocol's public docs. The 37 extra pages are ones GitBook leaves out of the menu while other pages still link to them.)

Version 0.4 was tested on six live GitBook sites: Mento, Virtuals Protocol, Thena, Moonwell, Hyperliquid and GitBook's own docs, 776 pages in all. Every page built with its formatting, every old page address lands on a new page, and no link inside the sites is broken. On two of them, 38 links point at headings the original pages no longer have; those open the top of the page and are listed in the report.

## What carries over

| GitBook | Becomes |
| --- | --- |
| Sidebar sections, nesting, hidden sections | Starlight sidebar with GitBook's own section names |
| Hints, tabs, expandables, steppers | Asides, tabs, questions that open and close, numbered steps |
| Maths, footnotes, columns, videos | Formulas drawn when the site is built, notes at the end of the page, columns placed one under the other, a player or a link |
| Page descriptions and breadcrumbs | Same place, under and above the title |
| Content-ref and card tables | Link cards and card grids |
| Code blocks (incl. HTML-exported highlighting) | Code blocks with titles and copy button, every character kept |
| Tables (incl. links and code in cells) | Bordered tables that scroll sideways on phones |
| Images and file attachments | Downloaded into `public/assets`. Files it can't match to an address are listed in the report |
| Animated GIFs | Re-encoded to MP4, 10–50× smaller (needs ffmpeg) |
| Internal links, `/pages/<id>` links | Rewritten to the new paths, and links to a heading still land on that heading |
| Pages hidden from the menu that other pages link to | Converted too, and kept out of the menu, search and `llms.txt` |
| Old URLs, incl. ones GitBook forwards and your docs still link to | 301 redirects for Vercel, Netlify and Cloudflare Pages |
| Logo, favicon, colours, header colour and links, home cover | Copied from the live site, for light and dark. The accent, link and header colours are adjusted where needed so text reads at 4.5:1 or better |
| `llms.txt` and `.md` pages for AI agents | Rebuilt on every build: `llms.txt`, `llms-full.txt` and `/<page>.md` |

**Check `MIGRATION_REPORT.md` before you go live.** It lists what Unbook knows it could not carry over: links GitBook itself has lost, headings that no longer exist, pictures that could not be downloaded, blocks it doesn't know. `--build` also checks every link and image that points inside the new site (not links to other websites). Read through your most important pages yourself too.

If one page has something Astro can't build, that page is shown as plain text and named in the report, so the rest of the site still builds.

It exits with 0 when all is well, 1 when it could not run, and 2 when the site was made but a page is missing, shown as plain text, or has a broken link.

## Safe on sites you don't control

Pages are treated as text, never as code: scripts, `javascript:` links and stray template tags are dropped, SVG pictures with scripts are cleaned or left out, attachments a browser would run (HTML, JavaScript) are not saved, and a page can't make Unbook open addresses on your own network, read files outside the docs folder or write outside the output folder. Other attachments are copied as they are, so check any programs among them.

## Options

```
--out <dir>          output folder (default: <name>-docs); must be empty or new
--force              replace what an earlier run left in that folder
--build              install deps, build dist/, check links and redirects
--name <title>       site title (default: from the docs)
--site <url>         final docs URL, for the sitemap
--from <folder>      convert a GitBook Git Sync folder (SUMMARY.md) instead of a URL
--demo [note]        "unofficial preview" banner + noindex
--brand <hex>        your brand colour (for --from, or to override GitBook's)
--header <hex>       paint the header in this colour
--no-brand | --no-video | --no-images | --max-image-mb <n> | --gif-mb <n>
```

## Change the look

In the site Unbook makes, colours are variables at the end of `src/styles/custom.css`, header links and the home cover are in `src/brand.json`, and the page parts are small files in `src/components/`.

## Deploy

`dist/` is plain static files: put it on Vercel, Netlify or Cloudflare Pages and point your docs domain at it. The redirect files are already in place. Then switch off GitBook Git Sync and rotate any keys that lived in GitBook.

## Not yet supported

OpenAPI reference blocks (linked, not rendered), GitBook variants/versions, multiple languages, GitBook's AI assistant, and private GitBook spaces (use `--from` with a Git Sync export instead). Issues and PRs welcome.

Converting needs Node 18, and building needs Node 22.23.4 or newer, which is what Astro asks for. MIT licensed. Not affiliated with GitBook.
