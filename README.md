[![Unbook: Leave GitBook. Keep your docs. A sample docs site split by a slider: before, with a “Powered by GitBook” badge, and after, without it](docs/header.png)](https://safwaankira.github.io/unbook/)

# Unbook

**Leave GitBook. Keep your docs.** Unbook turns any public GitBook site into a self-hosted [Starlight](https://starlight.astro.build) (Astro) docs site in one command: static files you own, with search, dark mode, your own look, and every current page link redirected.

**[See it before and after →](https://safwaankira.github.io/unbook/)**

```bash
npx github:safwaankira/unbook https://docs.yourproject.xyz --build
```

```
✓ Copied logo, favicon, colours, header links from the GitBook site
✓ Found 73 pages on https://whitepaper.virtuals.io (via llms.txt)
✓ Converted 110 pages (37 hidden from the menu but linked), self-hosted 154 images
✓ Mapped 113 old GitBook URLs, 4 renamed pages for Vercel, Netlify and Cloudflare
✓ Wrote whitepaper-docs in 11.6s (11 items to review in MIGRATION_REPORT.md)
✓ Dependencies ready
✓ Built the static site in 8.8s (dist/)
✓ llms.txt for AI agents: 73/73 pages available as Markdown
✓ Old URLs: 113/113 have a built target page
✓ Link check: pages: 111  internal links/images checked: 5100  broken: 0  still pointing at GitBook: 7
```

(Virtuals Protocol's public docs. The 37 extra pages are ones GitBook leaves out of the menu while other pages still link to them.)

Version 0.3 was tested on four live GitBook sites (Mento, Virtuals Protocol, Thena and Moonwell: 296 pages). Every page converted and built, every old page URL lands on a new page, and the link check found no broken links.

## What carries over

| GitBook | Becomes |
| --- | --- |
| Sidebar sections, nesting, hidden sections | Starlight sidebar with GitBook's own section names |
| Hints, tabs, expandables, steppers | Asides, tabs, questions that open and close, numbered steps |
| Page descriptions and breadcrumbs | Same place, under and above the title |
| Content-ref and card tables | Link cards and card grids |
| Code blocks (incl. HTML-exported highlighting) | Code blocks with titles and copy button |
| Tables (incl. links and code in cells) | Bordered tables that scroll sideways on phones |
| Images and file attachments | Downloaded into `public/assets` |
| Animated GIFs | Re-encoded to MP4, 10–50× smaller (needs ffmpeg) |
| Internal links, `/pages/<id>` links | Rewritten to the new paths |
| Pages hidden from the menu that other pages link to | Converted too, and kept out of the menu, search and `llms.txt` |
| Old URLs, incl. ones GitBook forwards and your docs still link to | 301 redirects for Vercel, Netlify and Cloudflare Pages |
| Logo, favicon, colours, header colour and links, home cover | Copied from the live site, for light and dark. Links and small text are adjusted where needed so they read at 4.5:1 or better |
| `llms.txt` and `.md` pages for AI agents | Rebuilt on every build: `llms.txt`, `llms-full.txt` and `/<page>.md` |

Anything it can't convert cleanly is listed in `MIGRATION_REPORT.md`, and `--build` checks every link and image in the result.

## Options

```
--out <dir>          output folder (default: <name>-docs)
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

Building needs Node 22.23.4 or newer, which is what Astro asks for. MIT licensed. Not affiliated with GitBook.
