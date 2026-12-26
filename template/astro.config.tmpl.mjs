// @ts-check
import { defineConfig } from 'astro/config';
import starlight from '@astrojs/starlight';
import markdoc from '@astrojs/markdoc';
import llms from './llms.mjs';
import guard from './guard.mjs';

const title = __TITLE__;
const sidebar = __SIDEBAR__;

export default defineConfig({
  site: __SITE__, // set to your new docs domain
  integrations: [
    guard(), // stops the build if a page tries to pull in a file from outside src/
    markdoc(),
    starlight({
      title,
      logo: __LOGO__,
      favicon: __FAVICON__,
      customCss: ['./src/styles/custom.css'],
      components: {
        Sidebar: './src/components/Sidebar.astro',
        PageTitle: './src/components/PageTitle.astro',
        SocialIcons: './src/components/HeaderLinks.astro',
      },
      head: __HEAD__,
      lastUpdated: false,
      pagination: true,
      sidebar,
    }),
    llms({ title, sidebar }), // llms.txt, llms-full.txt and a .md copy of each page, for AI agents
  ],
});
