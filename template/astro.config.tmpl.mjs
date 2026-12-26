// @ts-check
import { defineConfig } from 'astro/config';
import starlight from '@astrojs/starlight';
import markdoc from '@astrojs/markdoc';
import llms from './llms.mjs';

const title = __TITLE__;
const sidebar = __SIDEBAR__;

export default defineConfig({
  site: __SITE__, // set to your new docs domain
  integrations: [
    markdoc(),
    starlight({
      title,
      logo: __LOGO__,
      favicon: __FAVICON__,
      customCss: ['./src/styles/custom.css'],
      social: __SOCIAL__,
      head: __HEAD__,
      lastUpdated: false,
      pagination: true,
      sidebar,
    }),
    llms({ title, sidebar }), // llms.txt, llms-full.txt and a .md copy of each page, for AI agents
  ],
});
