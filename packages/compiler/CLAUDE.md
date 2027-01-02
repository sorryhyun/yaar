# Compiler Package

Transforms TypeScript apps into self-contained HTML files using Bun's bundler. Resolves `@bundled/*` imports, injects SDK scripts and design tokens, extracts app protocol manifests.

## Commands

```bash
bun run build            # Build (tsc)
bun run typecheck        # Type check only
bun run lint             # ESLint (shims get browser globals and no ts-nocheck ban)
bun run dev              # Watch mode
```

## Directory Structure

```
src/
├── index.ts               # Barrel exports — the whole public surface, deep imports are internal
├── compile.ts             # Core: Bun.build() → HTML wrapper with embedded JS + SDKs; compileTests() → dist/test.html
├── typecheck.ts           # tsc integration (loose mode, 30s timeout); runs TypeScript 7 from `@typescript/native`
├── sandbox-tsconfig.ts    # sandboxCompilerOptions + sliceBundledTypes — the one TS view of a sandbox, shared by typecheck and references
├── references/
│   ├── index.ts           # findReferences() / typeAt() host — one idle-reaped Worker, per-query timeout, `unavailable` in exe
│   ├── worker.ts          # Worker entry — LRU of 2 warm SandboxReferences
│   ├── service.ts         # LanguageService over a sandbox: symbol resolution, references, callers (call hierarchy, or derived), quick info
│   └── types.ts           # FindReferencesQuery / FindReferencesResult, TypeAtQuery / TypeAtResult
├── config.ts              # CompilerConfig (projectRoot, isBundledExe)
├── paths.ts               # MODULE_ROOT / PACKAGE_ROOT / SHIMS_DIR — the one src-vs-dist derivation
├── load-typescript.ts     # Memoized runtime `import('typescript')`, null in exe mode (YAAR_NO_TYPESCRIPT=1 forces it). `typescript` is an alias for 6: 7 has no compatible JS API
├── design-tokens.ts       # YAAR_DESIGN_TOKENS_CSS + describeDesignTokens()/…Brief() (generated token reference, two tiers)
├── sdk-scripts.ts         # The iframe SDK scripts baked into every dist/ (getSdkScripts) + computeSdkHash() over them and the tokens
├── build/
│   ├── build-app.ts       # buildAppBundle() — the one Bun.build call for an app (compile + fold + tests share it) + formatBuildLogs + siblingAssetError
│   ├── worker-plugin.ts   # `?worker` imports: placeholder in pass one, worker bundled and spliced in after (Bun deadlocks on a nested build inside onLoad)
│   ├── source-cache.ts    # AppSourceCache — one read of each source file per compile, never across two
│   └── build-manifest.ts  # SHA-256 source/app.json/SDK hashing for staleness detection
├── bundled/
│   ├── registry.ts        # BUNDLED_LIBRARIES / BUNDLED_SHIMS / GATED_* / SHARED_RUNTIME_LIBS / resolveBrowserEntry — data, no Bun API
│   ├── plugins.ts         # 4 Bun plugins: bundledLibrary, cssFile, assetDataUrl, solidHtmlSource
│   ├── three-renderer.ts  # app.json `"three": "webgpu"` — which three build `@bundled/three` means (readThreeRenderer)
│   ├── describe-library.ts # getBundledLibraryDetail() — slices the .d.ts for an agent: index / symbol / section / full (+ design-tokens pseudo-library)
│   ├── describe-upstream.ts # the export list of an npm package a block forwards (`export * from 'diff'`), read with the TS checker
│   ├── describe-summary.ts # an index line's summary (first sentence, clip caps) and `types:` list — shared by the two above
│   ├── ort-version.ts     # getOrtVersion() + the `define` that stamps it into yaar-ml's `?v=` runtime URLs
│   └── prebundle.ts       # prebundleLibrary(name) — shared by scripts/build/prebundle-libs.js and the completeness test
├── guards/
│   ├── guard-report.ts    # createAppSourceFile/walk/snippet/format — the shape all three guards share (ASCII rule lives here)
│   ├── app-guards.ts      # scanAppGuards — closing-tag rewrite + solid-html + mount scan over one file, one parse (plugin and typecheck format it)
│   ├── solid-html-guard.ts # Classifies broken solid-js/html templates (AST-based, fails the build)
│   ├── mount-guard.ts     # APP_MOUNT_ID + rejects render() into an element the wrapper never emits
│   ├── design-token-guard.ts # Rejects var(--yaar-*) names that can never resolve
│   └── design-class-guard.ts # Warns on y-* classes no stylesheet defines (CompileResult.warnings)
├── protocol/
│   ├── extract-protocol-dir.ts   # Protocol extraction entry point — picks the AST reader or the fold
│   ├── extract-protocol-ast.ts   # What `defineApp` means: locate the call, build the manifest, public entry points
│   ├── protocol-extractor.ts     # The reader: resolve a name, unwrap a value, flatten an object literal
│   ├── protocol-module-graph.ts  # Specifier resolution + per-module binding index (ModuleScope), ProtocolError
│   ├── fold-schemas.ts    # Runs a defineApp app in a Worker to read Zod schemas (and the whole manifest, without `typescript`)
│   ├── dedupe-schemas.ts  # Post-pass: repeated subschemas → one protocol-level `$defs` (content-neutral, idempotent)
│   └── replay-risk.ts     # Warns on add*/delete*-style commands that declare no `replay` (CompileResult.warnings)
├── bundled-types/
│   └── index.d.ts         # Type declarations for all @bundled/* imports
└── shims/
    ├── yaar/              # Main SDK, split into internal modules (index.ts is the only entry)
    │   ├── index.ts       # Barrel — the entire @bundled/yaar public surface
    │   ├── verbs.ts       # window.yaar global, read/invoke/list/describe/del/subscribe, stream, httpFetch, + the app/notifications/windows/links pass-throughs
    │   ├── app-storage.ts # appStorage (yaar://apps/self/storage/*)
    │   ├── artifact-storage.ts # outsideYaar/isPublishedArtifact + the IndexedDB stores appStorage and storage fall back to outside YAAR
    │   ├── shared-storage.ts # sharedStorage — the commons, scoped to shared/{appId}/ (+ publish, a server-side copy)
    │   ├── app-identity.ts # setAppId/getAppId — the app's own id, recorded by defineApp for shared-storage.ts
    │   ├── app-db.ts      # appDb + CollectionHandle (yaar://apps/self/db/*)
    │   ├── dialogs.ts     # showConfirm / showPrompt (no showAlert — showToast covers it)
    │   ├── ui.ts          # showToast, onShortcut, createKeyState, onSwipe, withLoading, tryToast, errMsg, wait, createStaleGuard, AppCommandError, defineAppCommand
    │   ├── sanitize.ts    # sanitizeHtml — the one DOMPurify policy (defaults + no forms) — and escapeHtml
    │   ├── boundary.ts    # safeParseOr — parse untrusted JSON, log, fall back (absence stays silent; `onInvalid` replaces the log)
    │   ├── standard-schema.ts # internal: isStandardSchema + describeIssues, shared by defineApp and safeParseOr
    │   ├── files.ts       # downloadBlob, blobToDataUrl, dataUrlToBlob, base64ToBytes
    │   ├── format.ts      # formatBytes, formatDuration, formatClock — one rendering per value, OS-wide
    │   ├── image.ts       # toWebP — the canvas re-encode round-trip apps kept hand-rolling
    │   ├── image-cache.ts # createBlobUrlCache + decodeImage — LRU blob URLs, peek, neighbour preload for readers/lightboxes
    │   ├── fonts.ts       # fonts.faces/faceCss/inline — YAAR's faces, subsetted server-side into a data: URL @font-face
    │   ├── rasterize.ts   # rasterize() — DOM → SVG foreignObject → canvas, with the six quiet failures closed
    │   ├── protocol-context.ts # createProtocolContext — runtime context for statically-declared handlers
    │   ├── define-app.ts  # defineApp() — registration timing, mounting, error contract, Zod params validation, keybinding dispatch, per-key describe()
    │   └── reactive.ts    # createPersistedSignal, createSharedSignal, createCollapsiblePanel, createAutosave
    ├── yaar-dev.ts        # Gated SDK: compile, typecheck, findReferences, typeAt, checkPermissions, deploy, per-app git history, compilePattern (from @yaar/lib) (requires bundles: ["yaar-dev"])
    ├── yaar-web.ts        # Gated SDK: browser automation (requires bundles: ["yaar-web"])
    ├── yaar-ml.ts         # Gated SDK: in-browser model inference via onnxruntime-web (requires bundles: ["yaar-ml"])
    ├── yaar-media.ts      # Gated SDK: mediaUrl() streaming via /api/media-proxy + yt-dlp audio download (requires bundles: ["yaar-media"])
    ├── test.ts            # @bundled/test — describe/test/expect runtime for src/**/*.test.ts; refused by the app build
    ├── lucide.ts          # icons as IconNode data + icon() renderer
    ├── three-addons.ts    # curated examples/jsm surface (three core stays external — one copy)
    ├── anime.ts           # v3→v4 easing name compat wrapper
    ├── mammoth.ts         # CommonJS default-export workaround
    ├── mediabunny.ts      # re-export barrel workaround
    ├── mermaid.ts         # lazy init, token theming, forced strict mode, serialized renders
    ├── marked.ts          # renderMarkdown — parse → sanitizeHtml → links out of the frame, one private Marked per call
    ├── dompurify.ts       # keeps purify.es.mjs off the entrypoint slot
    ├── uuid.ts            # re-export barrel workaround
    ├── zod.ts             # re-export barrel workaround for zod/mini
    ├── lodash.ts          # re-export barrel workaround for lodash-es
    └── pixi.ts            # re-export barrel workaround for pixi.js
```

## Compilation Flow

1. **Entry:** `compileTypeScript(sandboxPath, options)` — expects `src/main.ts`
2. **Token guard:** `scanTokens()` over every `src/**/*.{ts,tsx,css}` — fails the build before bundling if any `var(--yaar-*)` can never resolve. `scanClasses()` reads the same files for `y-*` classes nothing defines and returns them as `warnings` (never a failure)
3. **Bundle:** `Bun.build()` with 4 plugins resolves imports, transforms CSS, fixes solid-js/html closing tags, and runs the solid-html + mount guards
4. **SDK injection:** 13 iframe SDK scripts (ime-guard, autofill-guard, capture, storage, verbs, fetch-proxy, app-protocol, contextmenu, notifications, device, text-selection, windows, console) minified once and cached. `contextmenu` is baked rather than injected because `IframeRenderer`'s injection only reaches a same-origin frame (an origin-isolated app would otherwise forward none of the shell's reserved shortcuts)
5. **Protocol extraction:** AST parse of `export default defineApp({...})` for state/command/event descriptors → `dist/protocol.json`, then a gate that fails the build on anything unresolvable. `protocol/replay-risk.ts` adds a `warnings` entry for add*/delete*-style commands that declare no `replay`
6. **HTML wrap:** `generateHtmlWrapper()` creates self-contained HTML with design tokens CSS + `window.__yaar_links__` + SDK `<script>` + `window.__yaar_manifest__` + app `<script type="module">`. The links block is app.json's `"links"` (an origin relative hrefs in this app's content resolve against) and is emitted **for every app, empty or not** — its presence is also how the link guard tells a compiled app from a plain HTML document shown in a window
7. **Manifest:** Write `dist/.build-manifest.json` with source hash, app.json hash, SDK hash, compiler version

The AST reader also records where each command and state descriptor is declared (`sources`,
never part of the manifest). `locateProtocolSources(srcDir)` answers that map with the AST pass
alone — no schema fold — and is what the server's app clone returns as `protocolSources`.

Extraction runs *after* bundling (so genuine build errors keep precedence) and *before* the
HTML wrap, because the wrapper carries the extracted manifest back into the page.

## Protocol Extraction

The manifest an agent reads is built from source at compile time, while the manifest the
app actually serves is built at runtime by the iframe SDK from the same `defineApp({...})`
config. **Those two must agree.** A command that runs but never reaches `dist/protocol.json` is
invisible to agents while every build signal stays green, hence the standing rule:
**refusal over omission.**

A descriptor's optional `describe()` is the one field deliberately outside that agreement — it is
a runtime handler like `get`/`run`, answered per key on demand, so it reaches neither manifest and
the extractor skips it with the other functions.

`protocol/extract-protocol-dir.ts` is the entry point and picks between two implementations:

| | the AST reader (`extract-protocol-ast.ts` over `protocol-extractor.ts` / `protocol-module-graph.ts`) | `fold-schemas.ts` |
|---|---|---|
| When | `typescript` loads (normal builds) | a `defineApp` app whose schema is not a constant, or any `defineApp` app with no `typescript` |
| Reach | follows relative imports, `...spreads`, `const` refs, `as const` | whatever the app actually evaluates to |
| Values | constant-folds `+` concatenation anywhere, including inside `params` | `z.toJSONSchema()` of the running schema |
| Unresolvable | **hard build error with `file:line:col`** | **hard build error naming the descriptor path** |

Set `YAAR_NO_TYPESCRIPT=1` to reproduce a no-`typescript` environment on a dev machine. No shipped
configuration reaches that path: the exe embeds `typescript` (`build/exe-bundle.js`) and a repo
install gets it as a devDependency.

`app.register({...})` is **removed**, and both readers refuse it by name rather than reporting
"declares no protocol" — both raise the same `APP_REGISTER_REMOVED_MESSAGE`, so an author cannot
tell which environment answered.

Because the AST path resolves spreads, **descriptor maps may be split across files by domain** —
`commands: { ...fileCommands, ...gitCommands }` where each map lives in its own module. This is
what the extractor exists to allow; `apps/devtools/src/protocol/` is the reference case.

What it refuses, always with a location: a spread of a call result, a descriptor imported
from a package (resolution is deliberately app-local), a `${...}` template description, a
missing `description`, a method shorthand, a non-constant `params`/`schema` (outside
`defineApp`), **two commands reachable by the same name or alias**, and a command key that
breaks the group rule (`listCommandKeyIssues`: more than one `/`, or a group named like an
ungrouped command). One bad entry
rejects the **whole** manifest — a partial manifest is the failure mode, not a consolation prize.

### Zod schemas (`protocol/fold-schemas.ts`)

`defineApp` accepts a Zod schema wherever a JSON-Schema literal goes. `z.object({...})` is a
builder chain, not a constant, so the static evaluator *defers* it — records the descriptor path
and lets the fold resolve it — rather than erroring. Deferral is sound because `defineApp`'s config
is reachable at runtime as the entry module's default export.

The fold builds the app together with a generated entry that imports `@bundled/zod`, prepends
browser-global stubs, and runs the result in a **Worker**. Three consumers, one artifact:
`dist/protocol.json` gets the folded JSON Schema; `window.__yaar_manifest__` carries the same bytes
back into the page; and the app keeps the schema object and validates each call through its
Standard Schema `~standard.validate`, so `run` receives the **parsed** value.

Without `typescript` the fold produces the whole manifest rather than just the deferred schemas,
which is what lets a `defineApp` app build at all in that environment. A `fold-schemas.test.ts`
case asserts both readers return the identical manifest for one app.

Three rules exist because breaking them produces a manifest that *disagrees with the runtime and
says nothing about it* — worse than a failed build, since every signal stays green. **The full
reasoning for each, plus why the Worker's `window`/`document` stubs are load-bearing and what
`explainImportFailure` exists to catch, is `fold-schemas.ts`'s header.**

- **Which `defineApp`.** The call must be the SDK's, and its result must be the entry module's default export. An app declaring its own `defineApp` is not matched. The mirror rule guards the removed shape: only a call whose receiver *resolves* to the SDK's `app` object is refused as a leftover registration — `Chart.register(...)` ships in a bundled app today, so the name is not the test.
- **Which wrappers are transparent.** `defineAppCommand({...})` is stepped over because the shim's is the identity function. Any callee this app *declares* must prove it — resolve to `(d) => d` or equivalent — including one named `defineAppCommand`.
- **Which bindings are readable.** `const` only, and lexical scope is honored. A `let`, a parameter, or a destructured binding is unreadable and errors rather than falling back to a same-named module binding.

### Shared subschemas (`protocol/dedupe-schemas.ts`)

The manual an agent reads has a hard size ceiling, and most of the excess is *restatement*. This
pass hoists any subschema stated twice into one protocol-level `$defs` and points at it. It runs in
`extract-protocol-dir.ts` after **both** readers, so a JSON-literal app that hand-duplicates a
shape is folded like a Zod one, and the compile and `deploy.ts`'s re-derivation cannot disagree.
Its counterpart is one option in the fold: `toJSONSchema(..., { reused: 'ref' })`.

Four rules, **each with the failure behind it in the file header**:

- **A descriptor's top-level schema is never hoisted.** The iframe bridge and `renderSignature` read `params.properties`/`required` straight off it; behind a pointer both become "declares nothing".
- **Refs are protocol-relative** (`#/$defs/name`); the manifest is the schema document.
- **Renaming and orphan-pruning read `$ref` generically**, so a pointer in an unrecognized position is never left dangling. Counting and substitution stay schema-aware.
- **Idempotent, and lossless byte-for-byte.** `resolveSchemaRefs` (exported for the tests) is the contract as code.

Names are derived from the shape because the reader is a model and the name is documentation.
Anything under ~120 bytes stays inline. **Consumers must resolve** — server-side that is
`server/src/lib/schema-refs.ts`.

## Tests and Workers

**`compileTests(sandboxPath)`** builds every `src/**/*.test.ts` into `dist/test.html` — the app
pipeline with a generated entry in place of `src/main.ts`, unminified. Each test file is a dynamic
`import()` so one that throws at load is reported by name (Bun inlines them; still one file). The
page exposes `window.__yaar_tests__.run({ filter?, verbose? })`, which Dev Tools' `test/run` evals
in a preview-principal window. It never writes `dist/index.html` or the build manifest: deploy ships
those. `@bundled/test` resolves only in this build (`BuildRole` `'test'`); the app build refuses it,
which is what keeps test code out of a deployed app.

**`import W from './x.worker.ts?worker'`** bundles the worker through the same plugins (`BuildRole`
`'worker'`, which refuses `@bundled/yaar*` — the SDK is on `window`) and inlines it as a string; the
default export starts a module worker from a Blob URL. Two passes because Bun deadlocks when a
plugin awaits a nested `Bun.build` from `onLoad`: the first pass emits a placeholder token, and
`inlineWorkers` builds each recorded worker afterwards and splices it in. Worker cycles are refused.

## Runtime-Contract Guards

Three defects compile clean, typecheck clean, and then produce a blank or unstyled
window at runtime. They share one shape: **the app asserts a fact about the runtime
environment that the compiler owns but never checked.** Each guard closes one, and
each derives its expectation from the compiler's own output so it cannot drift.

| Guard | Rejects | Why tsc can't |
|---|---|---|
| `guards/solid-html-guard.ts` | `html` templates that drop text or throw a stackless `SyntaxError` | the template is parsed at runtime by `new Function` |
| `guards/mount-guard.ts` | `render(App, document.getElementById('root'))` — any id but `APP_MOUNT_ID` | `getElementById('root')!` is perfectly well-typed |
| `guards/design-token-guard.ts` | `var(--yaar-space-2)` — a token the compiler never defines | CSS custom properties are untyped strings |

- **Mount:** `APP_MOUNT_ID` is the single source of truth — `generateHtmlWrapper` emits
  `<div id="${APP_MOUNT_ID}">` and the guard checks against the same constant. Scoped to
  the *render target*, not to element lookups in general.
- **Tokens:** the known set is parsed out of `YAAR_DESIGN_TOKENS_CSS`. A token the app
  declares itself is legal, and so is `var(--yaar-x, fallback)` — a fallback is exactly
  how you opt out. Suggestions rank by *segment overlap* before edit distance.
- **Classes** (`guards/design-class-guard.ts`) are the one check that **warns** instead of
  failing, because which string is a class list is a heuristic. It reads only unambiguous
  class positions (`class=`/`className=` values, `class:` properties, `classList.*()`
  arguments), skips any name it cannot read whole (`y-btn-${v}`, `'y-tone-' + t`), and
  counts classes the app defines in its own CSS as known. It deliberately has **no
  unused-class check** (apps style DOM that libraries create, e.g. `d2h-*`).
- **Guard messages must be ASCII**: those raised from a Bun plugin pass through an error
  path that mangles non-ASCII bytes (an em dash arrives as `â`). The rule, the walk, the
  snippet, and the `path:line:col` / `problem:` / `fix:` rendering live once in
  `guards/guard-report.ts`. Each guard keeps its own headline — parameterized, not unified.
- **One pipeline, two formatters:** the closing-tag rewrite and the solid-html + mount scans
  run through `scanAppGuards` (`guards/app-guards.ts`); the bundler plugin throws its
  findings, `scanProjectGuards` (`typecheck`) renders them as tsc-style diagnostic lines.

## Bun Plugins (`bundled/plugins.ts`)

**`bundledLibraryPluginBun(allowedBundles, threeRenderer)`** — resolves `@bundled/*` imports with priority:
1. Embedded (`globalThis.__YAAR_BUNDLED_LIBS` for standalone exe)
2. Shim (local wrapper in `shims/`)
3. Browser-aware (reads package.json exports, prefers browser condition)
4. Fallback (`Bun.resolveSync`)
5. Disk (`bundled-libs/` next to exe)

Gating: any `yaar-*` extended SDK (`yaar-dev`, `yaar-web`, `yaar-ml`, `yaar-media` — `GATED_BUNDLED_LIBRARIES`) requires explicit `"bundles"` in app.json.

Bare imports of a **shared runtime** (`SHARED_RUNTIME_LIBS`: solid-js and its sub-packages, plus
`three`) are intercepted and pointed at the one shared bundle. Both are correctness rules, not size
ones: two copies of solid are two reactive runtimes with invisible signals across the seam, and two
copies of three are two `Object3D` classes with every `instanceof` across the seam silently false.
Held from the other side by `prebundle.ts`, which keeps the copy out of every *other* artifact —
solid through `Bun.build`'s `external` array, three through an `onResolve` hook, because an array
entry externalizes a package *and all its subpaths* and would take `three/addons/*` with it.

three has **two roots**, `three` and `three/webgpu`, each inlining `three.core.js` in its exe
artifact — so an app links exactly one, chosen by app.json `"three": "webgpu"`
(`bundled/three-renderer.ts`). Under it, `@bundled/three` and every bare `three` (the addons) and
`three/webgpu` (`three/tsl`) resolve to the WebGPU build; without it `@bundled/three/webgpu` and
`/tsl` are refused by the build *and* by typecheck (`sandbox-tsconfig.ts` slices them out, and
swaps the `@bundled/three` block for a WebGPU one in an opted-in app). It is deliberately not a
`bundles` entry: the server renders every `bundles` entry as a privileged-SDK grant. The identity
test that can actually fail is the exe-mode one in `three-addons.test.ts` — in a repo install both
roots import the same `three.core.js` file and Bun dedupes them regardless.

**`cssFilePlugin()`** — converts `.css` imports to JS that injects a `<style>` element at runtime.

**`assetDataUrlPlugin()`** — inlines imported binary assets as base64 `data:` URIs, so
`import logo from './logo.png'` yields a string usable in `<img src>`, CSS `url()`, `fetch()`,
`new Audio()`. Covers `ASSET_MIME_TYPES`; `*.png`-style ambient declarations in
`bundled-types/index.d.ts` keep typecheck green, and `asset-imports.test.ts` asserts the two
lists are the same set. (A plugin because Bun's `loader: { '.png': 'dataurl' }` is a no-op in
the programmatic bundler.) Inlined bytes cost ~33%; `LARGE_BUNDLE_WARN_BYTES` (15MB) warns on the total. The same plugin inlines
`TEXT_ASSET_EXTENSIONS` (`.html`, `.htm`) as the file's *text* — markup for `innerHTML`/`srcdoc`,
where a data URI is useless — declared as `const text: string` modules and parity-tested the
same way. Without it Bun's native HTML loader claims the import and the build fails.

An import of any *other* extension would fall through to Bun's `file` loader and emit a sibling
file the single-HTML output never carries (green build, runtime 403). `siblingAssetError()` in
`build/build-app.ts` fails the build on any `kind: 'asset'` artifact, from both the compile and the
schema fold — by artifact kind, not an extension denylist.

**`solidHtmlSourcePlugin()`** — reads each TypeScript source once, rewrites `</${Component}>` to `</>` (closing tags cause expression index misalignment in solid-js/html) — a regex over the file's whole text, so it also hits `</${tag}>` in plain template strings that build HTML (see `apps/CLAUDE.md` Solid gotchas), then fails the build on `html` templates that would silently drop text or throw a stackless `SyntaxError`. The fast gate intentionally recognizes the current literal `` html` `` spelling and does not trace the tag's import. `typescript` is absent in exe mode, so validation no-ops there while the rewrite still runs.

Bundled-library resolution logs are quiet by default. Set `YAAR_DEBUG_BUNDLED_LIBS=1` to print plugin initialization, resolution strategy, and resolved filesystem paths.

**`typecheckSandbox(path, { bundles })`** — runs the real TypeScript JS entry through Bun and removes ambient declarations for gated SDKs not present in `app.json` `bundles` (and for `@bundled/three/webgpu`/`tsl` unless app.json says `"three": "webgpu"`). Compile and typecheck therefore reject the same unauthorized imports.

**`findReferences(path, query, { bundles })`** — symbol references and callers, from a TypeScript
LanguageService built on `sandbox-tsconfig.ts`, the same options and grant-sliced declarations
typecheck hands tsc, so both describe the same program. Five rules:

- **Never on the calling thread.** Building a program is synchronous and takes about a second per
  10k lines; the caller is the server's event loop. It runs in one Worker that keeps up to two
  programs warm (file versions are mtimes) and is terminated after 5 idle minutes or on a timeout.
- **`unavailable`, never an empty success**, where there is no TypeScript (the exe) — "no
  references" is a real answer someone would act on.
- **Callers come from call hierarchy when it can start, else from call-site references** grouped by
  enclosing function (`callersFrom` says which). Call hierarchy cannot start from a variable, and a
  signal setter is one. A query from the renamed end of `export { a as b }` also re-queries from the
  original, because references do not cross a rename backwards.
- **`typeAt` is the same service, not a second one.** It resolves `symbol`/`line`/`column`
  exactly as `findReferences` does and answers `getQuickInfoAtPosition` — the hover text —
  from the warm program, so "what type is this" costs no typecheck. The worker request
  carries an `op`; both ops share the LRU.
- **Production references before test files** (`*.test.ts`, `test/`, `__tests__/`), with
  `testReferences` counting the latter, so a `maxResults` cap clips tests first; `excludeTests`
  drops them.

## Adding to the Agent-Facing Surface

Two standing bars, because everything this package exports is read by an app-authoring
agent before it is called by an app:

- **No new `@bundled/yaar` export without 3+ existing hand-rolled call sites in the app
  fleet.** The full declaration is ~65KB (hence `inspect/library` on `yaar` answers with a
  ~6KB index), and every export lengthens the index an agent reads. **Count call sites by
  contract, not by shape** — a grep counts the same silhouette; only reading them counts the
  same contract. Calibration: `safeParseOr` (82 call sites / 22 apps), `tryToast` (~38 real of
  ~50 matches), `escapeHtml` (6).
- **No new `BUNDLED_LIBRARIES` entry without a concrete first consumer.** Registry entries
  are prebundled into the standalone exe, so a speculative one costs artifact bytes
  permanently. Adding one later is one line plus a `.d.ts` block.

No set-completion ("we have confirm and prompt, so add alert") and no anticipation — that is how
`showAlert`, `clsx`, `konva`, `p5` got in and had to be pruned.

Two SDK exports are **frozen** — don't grow them without new demand: `appDb` (2 consumers, kept
because a document store is a capability) and `createAutosave` (1 consumer; if a second app
skips it *because* of its weight, shrink it to what slides-lite uses).

## Bundled Libraries

**`BUNDLED_LIBRARIES` in `bundled/registry.ts` is the authoritative list** — also served at
`GET /api/dev/bundled-libraries`, and linted against the docs by
`scripts/check/doc-freshness.ts`. Don't keep a copy here — the enumerated, lint-checked list for
readers is [`docs/guides/yaar_sdk.md`](../../docs/guides/yaar_sdk.md#bundled-libraries), the mechanism is
[`docs/architecture/app_pipeline.md`](../../docs/architecture/app_pipeline.md), and the root
[`CLAUDE.md`](../../CLAUDE.md#apps-system) points at the registry.

`getBundledLibraryDetail(name, query)` (in `bundled/describe-library.ts`) backs the agent-facing
devtools command `inspect/library`. It slices the `declare module '@bundled/<name>…'` blocks out
of `bundled-types/index.d.ts` and prepends the `Yaar*` declarations they reference, transitively. A
block carrying `// ── Title ──` section headers (`yaar`, `yaar-web`) answers with an **index** by
default — section → export → first doc sentence — and `symbol` / `section` return one slice with
exactly the types it references (`full: true` returns the whole block). `describe-library.test.ts` holds the two invariants: the
index names every export, and a slice never names a module type it does not show.

A block that forwards a package wholesale (`export * from 'diff'`, or `export = X` of an import)
used to answer with that one line, or "0 exports in 0 sections" to a `symbol` query — so an
agent hand-wrote the line diff `diff` already ships. `bundled/describe-upstream.ts` now lists
the package's exports from its own types (resolved from this package's node_modules with the
TypeScript checker, cached per specifier), appended to the answer as a `## Re-exported from`
index, and a `symbol` miss in the block falls through to the upstream declaration plus the
package types it names. Large packages collapse name lists to counts past a budget. Where the
types cannot be read (the exe ships no node_modules) the index says so instead of listing
nothing. This is why `getBundledLibraryDetail` is async.

Three rules about `bundled-types/index.d.ts` itself:

- **In a sectioned block, a new export goes under the section header it belongs to, and its
  doc comment's first sentence is its index line** — the whole of what an agent reads about it
  until it asks for more. An export with no doc comment is indexed by its bare signature.
- **In-block comments in bare `export * from 'pkg'` blocks are part of the tool's output; keep
  them accurate.** The upstream index lists names, not which one to reach for,
  so the `solid-js` blocks name what lives in each entry point and which export to reach for —
  including that **Solid does not diff**, so `produce` (not an Immer-style copy) is the right
  store-update primitive. `@bundled/mediabunny` and `@bundled/hls.js` carry the same kind of block.
- Beyond real modules it serves **pseudo-libraries** — describable but not importable.
  `design-tokens` returns `describeDesignTokens()` generated from `YAAR_DESIGN_TOKENS_CSS`. Its
  short form, `describeDesignTokensBrief()`, is what the App Authoring Contract embeds in the
  app agent's prompt (`server/src/agents/profiles/app-agent/index.ts`) — so the always-on copy carries every token *name* while
  values and the long class tail stay one describe away. Both tiers come from the same parse, and
  a test asserts **both** advertise every token the guard accepts, so what the compiler *rejects*
  and what it *tells agents exists* cannot diverge in either tier.

## Shims

Shims wrap npm packages with compatibility fixes or SDK wrappers. **Every shim file carries a
header comment with its full rationale — read it before changing or removing one.** Two clusters
are worth knowing about before you add a library:

- **`shims/yaar/`** — the SDK, a thin wrapper over the `window.yaar` global. Split into internal
  modules for ownership; `index.ts` is the sole entry (`BUNDLED_SHIMS` points at it), there are no
  `@bundled/yaar/*` subpath imports, and the declared type surface stays a single
  `declare module '@bundled/yaar'` in `bundled-types/index.d.ts`. Three exports worth calling out:
  `sanitizeHtml` is the single DOMPurify policy (apps must not import `@bundled/dompurify`
  directly), `toWebP` is the canvas re-encode round-trip, and
  `defineAppCommand`/`createProtocolContext` exist for descriptors declared outside the
  `defineApp({...})` literal (see Protocol Extraction).
- **The barrel-collapse cluster** (`uuid`, `zod`, `lodash`, `pixi`, `mediabunny`, and by
  variation `mammoth` and `dompurify`) — one shared Bun defect: **a pure re-export barrel
  collapses when prebundled directly** — the build succeeds and the breakage surfaces in exe mode.
  Routing through a shim makes the package an inner module Bun materializes first. **Any new
  barrel library needs the same treatment**; `prebundle-completeness.test.ts` catches it
  (including the default-export variant).

The remaining shims (`anime`, `mermaid`, `marked`, `yaar-dev`, `yaar-web`, `yaar-ml`) are per-library
adaptations; each header states its incident. `mermaid` and `marked` are also where a library's
render helper lives (`renderMermaid`, `renderMarkdown`) rather than on the `@bundled/yaar` barrel,
so an app that never renders a diagram or markdown does not pull the library in through the SDK.

## Build Manifest & Staleness

`isAppStale(appPath)` compares current source/app.json SHA-256 hashes against `dist/.build-manifest.json`. Apps recompile only when stale or compiler version bumps (`COMPILER_VERSION`). A `yaar-ml` app also goes stale when the installed onnxruntime-web differs from the manifest's `ortVersion`.

Every app also goes stale when what the compiler bakes into its dist/ changes: `sdkHash` is
`computeSdkHash()` (`sdk-scripts.ts`) over the iframe SDK scripts and the tokens stylesheet,
hashed from the strings rather than files so it matches in the exe. Anything else the compiler injects (the `@bundled/yaar`
shim, the HTML wrapper) still needs a `COMPILER_VERSION` bump.

## Key Patterns

- **Lazy SDK caching:** SDK scripts minified on first compile, reused for all subsequent compiles
- **One read per compile:** `compileTypeScript` creates an `AppSourceCache` and threads it through the token guard, the bundler's source hook, and protocol extraction. It is scoped to the call — a cache that outlived a compile would hand the next recompile stale source
- **Refusal over omission:** protocol extraction fails the build rather than emitting a manifest it had to guess around
- **`</script` escaping:** `generateHtmlWrapper` escapes `</script` sequences in JS to prevent premature tag closing
- **Deterministic hashing:** Source hash computed from sorted file list for consistent staleness detection
- **Path normalization:** `toForwardSlash()` used throughout for Windows compatibility with Bun.build
