import { defineConfig } from 'vite';

/**
 * The browser build.
 *
 * `esnext` because the entry point awaits a run bundle at module scope, and
 * because the recorded-run reader relies on `DecompressionStream` -- a browser
 * new enough for that is new enough for top-level await, so the older target
 * would only be buying compatibility with browsers that cannot open a bundle
 * anyway.
 *
 * Run bundles are served straight out of `runs/` in the project root, which the
 * dev server already exposes; `/?run=/runs/w0` therefore works with no copy
 * step. They are deliberately not part of a production build -- they are
 * hundreds of megabytes of local experiment output, not an asset.
 */
export default defineConfig({
  build: { target: 'esnext' },
  esbuild: { target: 'esnext' },
});
