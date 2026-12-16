import { fileURLToPath } from 'node:url';
import { defineConfig } from 'astro/config';
import mdx from '@astrojs/mdx';
import sitemap from '@astrojs/sitemap';
import expressiveCode from "astro-expressive-code";
import { pluginLineNumbers } from '@expressive-code/plugin-line-numbers'
import icon from 'astro-icon';
import toolApps from './src/integrations/tool-apps';

// https://astro.build/config
export default defineConfig({
  // site: 'http://localhost:4321',
  site: 'https://jeminpro.com',
  integrations: [
  expressiveCode({
    themes: ['dark-plus', 'github-light'],
    themeCssSelector: (theme) => `[data-theme="${theme.type}"]`,
    useDarkModeMediaQuery: false,
    // Inline code-block CSS. The deployed /_astro/ec.*.css file 404s, so the
    // copy button falls back to normal flow under the code block.
    emitExternalStylesheet: false,
    plugins: [pluginLineNumbers()],
    defaultProps: {
      showLineNumbers: false    }
  }), 
  mdx(), sitemap(),
  // A full path, so the dev server sees new icons in src/icons on Windows too
  // (with the default relative path, astro-icon watches C:\C:\... and misses them).
  icon({ iconDir: fileURLToPath(new URL('./src/icons', import.meta.url)) }),
  // Writes the service worker of each installable tool (src/data/tools.yaml).
  toolApps()]
});

