import adapter from '@sveltejs/adapter-cloudflare';
import { sveltekit } from '@sveltejs/kit/vite';
import { defineConfig } from 'vite';
import { documentCsp } from 'suite-web-shell/edge-security';

export default defineConfig({
  plugins: [sveltekit({
    adapter: adapter({ config: 'svelte-build.toml' }),
    // Keep the first render independent of an extra stylesheet round trip.
    inlineStyleThreshold: 12 * 1024,
    csp: {
      ...documentCsp,
      directives: {
        ...documentCsp.directives,
        'style-src-attr': [
          ...documentCsp.directives['style-src-attr'],
          // SvelteKit's live region uses this inline style to stay visually hidden.
          'sha256-S8qMpvofolR8Mpjy4kQvEm7m1q8clzU4dfDH0AmvZjo='
        ]
      }
    }
  })]
});
