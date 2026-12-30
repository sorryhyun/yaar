/**
 * The `@bundled/*` registry: which libraries exist, which of them are gated,
 * where their shims live, and how an npm package name becomes a browser entry.
 *
 * This is data plus one resolver, and it deliberately touches no Bun plugin API.
 * `typecheck.ts`, `prebundle.ts`, and `protocol/extract-protocol-dir.ts` all need
 * the names — and `toForwardSlash` — without wanting anything to do with
 * constructing a bundler plugin, which is what they used to import them from.
 */

import { readFileSync } from 'fs';
import { dirname, join } from 'path';
import { SHIMS_DIR } from '../paths.js';

/**
 * Normalize a file path to use forward slashes.
 * On Windows, path.join/resolve produce backslashes which can cause
 * Bun.build() plugin resolution failures ("AggregateError: Bundle failed").
 */
export const toForwardSlash = (p: string): string => p.replace(/\\/g, '/');

/**
 * Local shim files that wrap npm libraries with compatibility fixes.
 * When a @bundled/* import matches a shim, it resolves to the shim file
 * instead of the npm package directly.
 */
export const BUNDLED_SHIMS: Record<string, string> = {
  anime: toForwardSlash(join(SHIMS_DIR, 'anime.ts')),
  dompurify: toForwardSlash(join(SHIMS_DIR, 'dompurify.ts')),
  lodash: toForwardSlash(join(SHIMS_DIR, 'lodash.ts')),
  // `icon()` — the IconNode → SVG node renderer five apps hand-rolled. Also keeps
  // lucide's one-module-per-icon barrel from collapsing when prebundled.
  lucide: toForwardSlash(join(SHIMS_DIR, 'lucide.ts')),
  mammoth: toForwardSlash(join(SHIMS_DIR, 'mammoth.ts')),
  // `renderMarkdown` — parse → sanitize → rewrite links, the render seven apps
  // hand-rolled. Same placement rule as mermaid: the helper lives with the library.
  marked: toForwardSlash(join(SHIMS_DIR, 'marked.ts')),
  mediabunny: toForwardSlash(join(SHIMS_DIR, 'mediabunny.ts')),
  mermaid: toForwardSlash(join(SHIMS_DIR, 'mermaid.ts')),
  'pixi.js': toForwardSlash(join(SHIMS_DIR, 'pixi.ts')),
  // The test API for `src/**/*.test.ts` — importable only from a test build
  // (`compileTests`), so test code cannot ship in a deployed app.
  test: toForwardSlash(join(SHIMS_DIR, 'test.ts')),
  'three/addons': toForwardSlash(join(SHIMS_DIR, 'three-addons.ts')),
  uuid: toForwardSlash(join(SHIMS_DIR, 'uuid.ts')),
  zod: toForwardSlash(join(SHIMS_DIR, 'zod.ts')),
  // The yaar SDK is split into internal modules; index.ts is the barrel entry.
  // onResolve returns this path verbatim, so it must name a file, not a directory.
  yaar: toForwardSlash(join(SHIMS_DIR, 'yaar', 'index.ts')),
  'yaar-dev': toForwardSlash(join(SHIMS_DIR, 'yaar-dev.ts')),
  'yaar-web': toForwardSlash(join(SHIMS_DIR, 'yaar-web.ts')),
  'yaar-ml': toForwardSlash(join(SHIMS_DIR, 'yaar-ml.ts')),
  'yaar-media': toForwardSlash(join(SHIMS_DIR, 'yaar-media.ts')),
};

/**
 * Libraries with browser/node conditional exports that need consistent resolution.
 * Bare imports of these from within bundled code must resolve to the same path as
 * the @bundled/* aliased imports to prevent duplicate module copies.
 */
/**
 * Bare specifiers that must resolve to *one* shared bundle in a compiled app.
 *
 * A second copy is not a size problem, it is a correctness one: two copies of
 * three are two `Mesh` classes, and `instanceof` across the seam answers false;
 * two copies of solid are two reactive runtimes, and a signal created under one
 * is invisible to an effect created under the other. Both failures are silent
 * and neither has a build signal.
 *
 * Held from two sides — `prebundleExternals` keeps the copy out of every *other*
 * prebundled artifact, and the `onResolve` hooks in `plugins.ts` point every bare
 * import of these names at the one shared bundle.
 */
export const SHARED_RUNTIME_LIBS = [
  'solid-js',
  'solid-js/web',
  'solid-js/html',
  'solid-js/store',
  'three',
  // The other face of the same core — see `three-renderer.ts`. `three/tsl`
  // imports it bare, and an app built against it redirects bare `three` here too.
  'three/webgpu',
];

export const CONDITIONAL_EXPORT_LIBS = [
  'solid-js',
  'solid-js/web',
  'solid-js/html',
  'solid-js/store',
];

/**
 * Map of @bundled/* import names to actual npm module paths.
 * These libraries are installed as devDependencies and bundled into apps.
 *
 * **An entry needs a concrete first consumer.** Every name here is prebundled into
 * the standalone exe (`scripts/build/prebundle-libs.js` walks this map), so a
 * library no app imports costs exe bytes and widens the choice an app-authoring
 * agent has to make — tree-shaking makes it free per app, never free in the
 * artifact. `clsx`, `konva`, and `p5` were retired for exactly that (zero
 * consumers, each redundant with a kept library or a platform API); re-adding one
 * is this line plus a `.d.ts` block, so retirement is cheap to reverse the moment
 * a real consumer appears. A zero-consumer entry stays only when it is the sole
 * provider of a capability apps cannot reasonably hand-roll (`cannon-es`,
 * `matter-js`) or is deliberately hidden behind the SDK (`dompurify`, reachable
 * only through `sanitizeHtml`).
 */
export const BUNDLED_LIBRARIES: Record<string, string> = {
  'solid-js': 'solid-js',
  'solid-js/html': 'solid-js/html',
  'solid-js/web': 'solid-js/web',
  'solid-js/store': 'solid-js/store',
  uuid: 'uuid',
  lodash: 'lodash-es',
  lucide: 'lucide',
  'date-fns': 'date-fns',
  anime: 'animejs',
  three: 'three',
  // Curated `examples/jsm` addons, through `shims/three-addons.ts`. Its own
  // `three` imports resolve to the entry above, never to a second copy — see
  // `SHARED_RUNTIME_LIBS`.
  'three/addons': 'three/addons',
  // The WebGPU build and its shader-node language, for an app whose app.json
  // says `"three": "webgpu"` (refused otherwise — see `three-renderer.ts`). In
  // such an app `@bundled/three` resolves to `three/webgpu` as well.
  'three/webgpu': 'three/webgpu',
  'three/tsl': 'three/tsl',
  'cannon-es': 'cannon-es',
  xlsx: '@e965/xlsx',
  'chart.js': 'chart.js',
  d3: 'd3',
  diff: 'diff',
  diff2html: 'diff2html',
  dompurify: 'dompurify',
  'matter-js': 'matter-js',
  tone: 'tone',
  // HLS (.m3u8) playback over MSE, for browsers with no native HLS (older desktop Chrome
  // and Firefox; Safari and Android Chrome play it natively). First consumer:
  // user-apps/reader-browser, which feeds it a `mediaUrl()` playlist from
  // `@bundled/yaar-media` so every segment fetch stays same-origin. No shim: the
  // ESM entry (`dist/hls.mjs`) is one flat pre-built module, not a barrel.
  'hls.js': 'hls.js',
  'pixi.js': 'pixi.js',
  mammoth: 'mammoth',
  marked: 'marked',
  mediabunny: 'mediabunny',
  mermaid: 'mermaid',
  prismjs: 'prismjs',
  zod: 'zod/mini',
  // First consumer: Dev Tools' `test/run`, through `compileTests`. Refused by the
  // app build (`plugins.ts`), so it is test-only rather than a gated SDK.
  test: 'test',
  yaar: 'yaar',
  'yaar-dev': 'yaar-dev',
  'yaar-web': 'yaar-web',
  'yaar-ml': 'yaar-ml',
  'yaar-media': 'yaar-media',
};

export const GATED_BUNDLED_LIBRARIES = Object.freeze(
  Object.keys(BUNDLED_LIBRARIES).filter((name) => name.startsWith('yaar-')),
);

/**
 * Resolve a npm package to its browser entry point by reading package.json exports.
 *
 * Bun.resolveSync() uses runtime (node/bun) conditions, which for packages like
 * solid-js resolves to the SSR build (dist/server.js) instead of the browser build
 * (dist/solid.js). This helper reads the exports map and picks the browser condition.
 *
 * A package with no exports map answers with its `module` field instead. Bun.resolveSync()
 * would take `main`, and a CommonJS entry prebundles to an artifact whose only export is
 * `default` — so `import { html } from '@bundled/diff2html'` compiled in dev, where the
 * package is an inner module, and failed in the exe. With an exports map `module` is never
 * consulted: solid-js's points at the SSR build.
 */
export function resolveBrowserEntry(npmName: string, fromDir: string): string | null {
  // Split 'solid-js/web' → pkg='solid-js', subpath='./web'
  const parts = npmName.split('/');
  const isScoped = npmName.startsWith('@');
  const pkgName = isScoped ? parts.slice(0, 2).join('/') : parts[0];
  const subpath =
    parts.length > (isScoped ? 2 : 1) ? './' + parts.slice(isScoped ? 2 : 1).join('/') : '.';

  try {
    const pkgJsonPath = Bun.resolveSync(`${pkgName}/package.json`, fromDir);
    const pkgDir = toForwardSlash(dirname(pkgJsonPath));
    const pkgJson = JSON.parse(readFileSync(pkgJsonPath, 'utf-8'));

    if (!pkgJson.exports && subpath === '.' && typeof pkgJson.module === 'string') {
      return toForwardSlash(join(pkgDir, pkgJson.module));
    }

    const exportEntry = pkgJson.exports?.[subpath];
    if (!exportEntry) return null;

    // Prefer browser > default import condition.
    // The browser condition can be a string or nested object with import/default.
    const browser = exportEntry.browser;
    if (browser) {
      const entry = typeof browser === 'string' ? browser : (browser.import ?? browser.default);
      if (entry) return toForwardSlash(join(pkgDir, entry));
    }

    // Fallback: use the top-level import/default condition.
    // For solid-js, the top-level `import` points to the browser build (dist/solid.js),
    // while node/worker/deno conditions point to server.js. If the browser condition
    // failed to resolve (e.g. on Windows where Bun.resolveSync may behave differently),
    // the top-level import is still the correct browser build.
    const topImport = exportEntry.import ?? exportEntry.default;
    if (typeof topImport === 'string' && !topImport.includes('server')) {
      return toForwardSlash(join(pkgDir, topImport));
    }

    return null;
  } catch {
    return null;
  }
}

/**
 * Get the list of available bundled libraries.
 */
export function getAvailableBundledLibraries(): string[] {
  return Object.keys(BUNDLED_LIBRARIES).filter((k) => !k.includes('/'));
}
