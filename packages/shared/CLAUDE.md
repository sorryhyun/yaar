# Shared Package

Shared types between frontend and server.

## Exports

- `actions.ts` - OS Actions DSL (includes `WindowState` with `appProtocol?: boolean`), `DeliveredAction` (an action plus the `agentId`/`requestId`/`monitorId` delivery stamps on it — what `ACTIONS`/`SNAPSHOT` carry), plus the runtime validation helpers `isWindowContentData` / `isContentUpdateOperationValid` and `applyContentUpdate`, the one `window.updateContent` reducer (server registry and frontend store both call it)
- `events/` - WebSocket event types, split by concern: `routing.ts` (`ClientEventType`/`ServerEventType` constants and the queue-bypass predicates, holding no interfaces so the other two can share it), `client.ts` (Client→Server interfaces + union), `server.ts` (Server→Client interfaces + union). `index.ts` re-exports all three
- `component-types.ts` - The Zod-free half of the Component DSL: enum value lists (`GAP_VALUES`, `BUTTON_VARIANTS`, …), the narrow renderer-facing types, `isComponent`. This is what the barrel exports.
- `components.ts` - The Zod half: `componentSchema`, `componentLayoutSchema`, `displayContentSchema`, and the inferred `ComponentLayout` / `DisplayContent`
- `schemas.ts` - The `@yaar/shared/schemas` entry point: every Zod-bearing export (component schemas + the whole bridge contract), kept off the barrel so the frontend does not bundle Zod
- `app-protocol.ts` - App Protocol types (manifest, state/command descriptors, postMessage protocol, `IFRAME_APP_PROTOCOL_SCRIPT`), plus `listKeybindingIssues` — the one exported keybinding entry point, shared by both protocol readers (combo normalization and the reserved-combo set are internal to it) — and `listReplayRisks`, the name heuristic behind the compile's and `check:apps`' warning about one-shot commands left to replay
  - Five request kinds: `manifest`, `query`, `command`, `eval`, and `describe`. The last documents
    **one** state key or command (`AppDescribeRequest`/`AppDescribeResponse`, `APP_MSG.describe*`)
    from an optional `describe()` the app attaches to that entry. `doc: null` is a real answer —
    the key exists and the app defines no `describe()` for it, so the server falls back to the
    manifest's static `description`; only a key that is absent is an error. Answered on demand,
    never folded into the manifest.
  - An `eval` request (devtools previews only — the server's gate) first installs a `__debug`
    getter on `window`, serving the registration's `debug` (`defineApp({ debug })`). Lazy on
    purpose: a window that is never evaluated never gets the global.
  - Outside YAAR — `outsideYaar()` in `dom/outside-yaar.ts`: a claude.ai Artifact viewer's
    frame (`window.claude`), or a top window holding no iframe token — the script also installs
    `window.yaarApp` (`manifest`, `state`, `command`, `describe`, Promise-returning, same lookups
    and params checks as the bridge), so an agent driving a published page in its own headless
    browser calls the protocol instead of clicking. Its `docs(name?)` serves the app's agent
    manual, which Artifact Publisher embeds as JSON in `<script id="yaar-app-agent-docs">`.
    Never installed inside a YAAR window, where the server-gated bridge stays the only door. The
    fetch proxy uses the same test to fetch directly there, and the `@bundled/yaar` shim
    imports it (`artifact-storage.ts`) for its storage fallback.
  - `AppManifest.$defs` carries subschemas more than one descriptor shares; every
    `{"$ref": "#/$defs/name"}` inside a `params`/`returns`/state `schema` resolves against it,
    so **the manifest is the schema document**. Filled by the compiler
    (`compiler/src/protocol/dedupe-schemas.ts`), absent for the apps that share nothing.
    `iframe-scripts/app-protocol.ts` copies the manifest field by field, so the table has to be
    copied with them or the served schemas point at nothing.
  - **Command groups:** a command key may be `group/name` (one `/`). `commandGroupOf`,
    `groupCommandKeys` and `listCommandKeyIssues` are the one reading of that rule — the
    compiler's two protocol readers gate on the last, the server's doors group by the second.
    The whole key is the name; the bridge resolves no bare leaf, and an unknown name that is a
    group's answers with the group's commands.
  - A command's `params` JSON Schema is **enforced** by the iframe bridge before the handler
    runs: a missing `required` key or a key absent from `properties` is rejected naming both
    the wrong keys and the accepted ones. `additionalProperties: true` opts a pass-through
    command out; a command that declares no `properties` stays free-form.
- `yaar-uri.ts` - Shared URI utilities: `parseYaarUri`, `buildYaarUri`, `resolveContentUri`, `extractAppId`, `parseFileUri`, `parseBareWindowUri`, `expandBraceUri`, plus the devtools preview identity helpers (`PREVIEW_APP_PREFIX`, `previewAppId`, `isPreviewAppId`)
- `fonts.ts` / `browser.ts` - Wire contracts of `yaar://system/fonts` and `POST /api/browser` (plain interfaces, no Zod). The server builds them; the app-facing `@bundled/yaar*` declarations in `compiler/src/bundled-types/index.d.ts` restate them, and `bundled-types-parity.test.ts` proves the restatement identical
- `host-contract.ts` - `YaarHost`, the `window.yaarHost` a native desktop window (YAAR's own WebView host, `packages/server/src/desktop-window/`) injects into the main frame only, and `YAAR_HOST_BINDING`, the raw webview binding its adapter calls. Types and constants only. No host (Chrome, dev) means every call site keeps its browser path; see the frontend's `lib/host.ts`. Per platform: `docs/installations/mac.md`, `docs/installations/android.md` (the APK speaks the same contract over androidx.webkit's WebMessage channel). App iframes never see the host object: the device handshake (`yaar:device-update`, `iframe-scripts/device-sdk.ts`) carries only `host: { platform, caps } | null`, and an app's `downloadBlob()` posts `APP_MSG.download` (`yaar:download`, bytes transferred, capped at `HOST_DOWNLOAD_MAX_BYTES`) for the shell to save through the host
- `capture-scale.ts` - `captureScale(w, h)`: image pixels per CSS pixel for a screen capture, aimed at a 1568px long edge (what a vision model resizes to) and clamped to 1–3×. Both capture paths use it — `iframe-scripts/capture.ts` for a window's `__screenshot` and the frontend's `captureMonitorScreenshot` for the whole monitor. The injected script bundles this function
- `dom/` - the `@yaar/shared/dom` subpath: DOM code the desktop and the injected scripts both run: `inlineFormState`, `scrubForXml`, `editableHoldsText`, `outsideYaar`, when a touch drag is the shell's (`touch-drag.ts`: `dragAxis`, `swipeDirection`, `panBlockFrom`, `freePullsFrom`) and text selection on a phone (`text-range.ts`). Off the barrel, which the server imports and which compiles without the DOM lib; built and typechecked by `tsconfig.dom.json`. Elements are recognised by `nodeType`/`tagName`, never `instanceof` (the callers are in different realms), and nothing but constants runs at module scope
- `iframe-scripts/` - The scripts that run inside app frames (capture, fetch-proxy, contextmenu, verb-sdk, windows-sdk, storage-sdk, notifications-sdk, device-sdk, text-selection, app-protocol, ime-guard, autofill-guard, console-capture), as ordinary modules. They ship as strings: `make iframe-scripts` bundles each to an IIFE in `injected-scripts.generated.ts`, which is checked in because the exe has no sources to bundle at runtime and this package's own build is `tsc`
  - **After editing anything here or in `dom/`, format, then run `make iframe-scripts` and commit the output.** The generated file records a hash of its inputs and `injected-scripts-sync.test.ts` fails when they have moved on
  - Each module exports `install()` and does nothing on import, so a test can import it (`@yaar/shared/iframe-scripts/<name>` from another package) or evaluate the shipped string over a stub `window`. `install()` opens with `installOnce(flag)`; module scope runs again on every injection, ahead of that guard
  - `APP_MSG.x` and `PALETTE_DARK.x` are written in as literals by the generator, or every bundle would carry the whole table. Importing anything else large is a cost paid in every compiled app
  - `injected-scripts.ts` (exported from the barrel) is the one list: `IFRAME_INJECTED_SCRIPTS`, which the desktop injects, and `IFRAME_BAKED_SCRIPTS`, the same plus `console-capture`, which the compiler bakes into every app
  - `ime-guard.ts` - swallows the composing-IME keydowns (notably Enter) a capture-phase `window` listener sees before any app handler, so a submit-on-Enter app doesn't fire early and double on commit
  - `text-selection.ts` - the phone's own text selection inside an app (#123): on `data-form-factor="mobile"` app content is `user-select: none` (fields excepted), a long-press selects a word as a `::highlight`, and the range is reported to the desktop (`APP_MSG.textSelection`), which draws the handles and menu and answers with `APP_MSG.textSelectionCommand`. Its behaviour is tested from the frontend (`tests/lib/frameTextSelectionScript.test.ts`), since it needs a DOM
  - `console-capture.ts` - overrides `console.log`/`warn`/`error`/`info` to post captured entries to the parent frame, for devtools to read as a preview app's console output
  - `prelude.ts` - reaching the backend from a frame: `connectApi()` (API base, live token), `yaarNamespace()`, `responseFromProxyPayload()`, `throwJsonError()`
  - `windows-sdk.ts` owns **everything about a link leaving an app**: `openUrl`, the
    `window.open` override, the click guard that keeps an anchor from navigating the app's own
    document, and the `yaar.links` surface (`open`/`onOpen`/`resolve`) an app configures all
    three through — keep it in this one script. The guard arms on `window.__yaar_links__` (emitted for every compiled app, carrying app.json's
    `"links"`) or on `window.__yaarAppRegistered`, so a plain HTML document previewed in a
    window still browses in place.

## OS Actions

The language AI uses to control the desktop. Defined in `src/actions.ts`.

Window actions (create, close, reload, focus, minimize, maximize, restore, move, resize, setTitle, setContent, updateContent, lock, unlock, capture), notifications (show, dismiss), toasts (show, dismiss), dialogs (confirm), user prompts (show, dismiss), app badge, desktop actions (refreshApps, createShortcut, removeShortcut, updateShortcut).

**Window Variants:** `standard` (default), `widget` (below standard), `panel` (fixed-position, no stacking)

**Content Renderers:** `markdown`, `table`, `html`, `text`, `iframe`, `component`

## WebSocket Events

See `src/events/client.ts` and `src/events/server.ts` for full Client→Server and Server→Client event types.

`UserMessageEvent` carries an optional `target?: 'monitor' | 'session'` (default `'monitor'`); the
CLI-panel toggle sets `'session'` to route the message to the session agent (see the frontend's
CLI Panel section).

## Component DSL

Interactive components for `component` renderer. Flat array only — no nesting.

Component types: `button`, `input`, `select`, `text`, `badge`, `progress`, `image`

Layout via `ComponentLayout`: `{ components: Component[], cols?: number | number[], gap?: 'none'|'sm'|'md'|'lg' }`

`DisplayContent` / `displayContentSchema` — non-component content schema for `create_window`/`update_window` MCP tools. Renderer: `markdown | html | text | iframe | table`. Content is a string or `{ headers, rows }` for table.

## Adding a New OS Action

1. Define action type in `src/actions.ts`
2. Route it in `@yaar/frontend`'s `store/desktop.ts` (`applySyncAction`, or `asyncActionRunner` if it reaches outside the store) — the frontend does not compile until it is
3. Emit it server-side (a `handlers/` verb over `features/` logic) if the agent needs it

## Zod Schema Guidelines (v4)

This package uses Zod v4 for schema validation. Follow these patterns.

### Naming Conventions

| Type | Convention | Example |
|------|------------|---------|
| Schema variable | `camelCaseSchema` | `buttonSchema` |
| Inferred type | `PascalCase` | `ButtonComponent` |
| Type guard | `isPascalCase` | `isComponent` |

### Schema Organization

```typescript
import { z } from 'zod';
const buttonSchema = z.object({          // 1. Leaf schemas first
  type: z.literal('button'),
  label: z.string().describe('Button text'),
});
const containerSchema = z.object({       // 2. Recursive: getter pattern (not z.lazy())
  type: z.literal('container'),
  get children() { return z.array(componentSchema); },
});
const componentSchema = z.discriminatedUnion('type', [buttonSchema, containerSchema]); // 3. Union
export type Component = z.infer<typeof componentSchema>;  // 4. Infer types
export { buttonSchema, componentSchema };                 // 5. Export schemas
```

### Zod v4 Patterns

- **Recursive types**: Use getter pattern, not `z.lazy()`
- **Documentation**: Use `.describe()` for MCP tool docs
- **Top-level formats**: Prefer `z.email()`, `z.uuid()` over method chains
- **Error messages**: Use `{ error: "message" }` parameter
- **Type guards**: For frontend (no Zod dep), export lightweight guards: `isComponent(v): v is Component`

### Export Strategy

Two entry points, and the split is enforced by what each file imports rather than by convention:

- **`@yaar/shared`** (the barrel) — types, enum value lists, lightweight guards. Imports no Zod, so
  the frontend bundle carries none. It re-exports schema-*inferred* types (`ComponentLayout`,
  `DisplayContent`, `Bridge*`) with `export type`, which is erased at emit.
- **`@yaar/shared/schemas`** — every Zod value: the component/display schemas and the whole
  extension-bridge contract. Imported only by the server (MCP tool validation, bridge frame parsing).

Adding a schema to the barrel silently re-adds ~100KB of Zod to the browser bundle. The check is
`grep -c zod packages/frontend/dist/main-*.js` after a build — it should stay at 0.