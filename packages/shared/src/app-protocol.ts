/**
 * App Protocol — self-describing JSON contract for agent ↔ iframe app communication.
 *
 * Apps register a manifest describing their capabilities (state keys, commands).
 * The agent discovers capabilities at runtime, then queries state or sends commands.
 *
 * Flow:
 *   Agent → MCP tool → ActionEmitter → WebSocket → Frontend → postMessage → Iframe App
 *   Iframe App → postMessage → Frontend → WebSocket → ActionEmitter resolves → MCP tool returns
 */

// ── Manifest types ──────────────────────────────────────────────────

export interface AppStateDescriptor {
  description: string;
  schema?: object;
}

/**
 * What should happen to this command when a remounted iframe replays the commands
 * it was sent before (see `AppWindowCoordinator.replayCommands`).
 *
 * - `'always'` (the default, and the behavior of every command that says nothing) —
 *   correct for a command whose whole job is to put the app back in a state the agent
 *   chose: `navigate`, `setDeck`, `setAppearance`. Running it twice lands in one place.
 * - `'never'` — the command appends, notifies, or is otherwise one-shot (`addMemo`,
 *   `sendInteraction`), or the app persists its effect itself and does not need telling
 *   again. Replaying it double-applies it, which is the failure this field exists for.
 */
export type AppCommandReplayPolicy = 'always' | 'never';

export interface AppCommandDescriptor {
  description: string;
  aliases?: string[];
  params?: object;
  returns?: object;
  /** Omitted means `'always'` — old apps keep today's replay behavior. */
  replay?: AppCommandReplayPolicy;
}

/**
 * Declares an event channel an app can emit on (via `app.emit(channel, payload)`).
 * Surfaced in the manifest so an agent can discover what it may subscribe to.
 */
export interface AppEventDescriptor {
  description: string;
}

export interface AppManifest {
  appId: string;
  name: string;
  state: Record<string, AppStateDescriptor>;
  commands: Record<string, AppCommandDescriptor>;
  /** Declared event channels this app may emit. Absent for apps that emit nothing. */
  events?: Record<string, AppEventDescriptor>;
  /**
   * Declarative keyboard shortcuts: combo → declared command name, e.g.
   * `{ "ArrowRight": "nextPage", "Ctrl+s": "save" }`. Dispatched inside the app
   * iframe while it has focus; combos without a Ctrl/Meta/Alt modifier are
   * suppressed when an editable element has focus, so `ArrowRight` never steals
   * cursor movement from a text input. `Ctrl` also matches `Cmd`.
   */
  keybindings?: Record<string, string>;
  /**
   * Subschemas shared by more than one descriptor, hoisted here by the compiler's
   * `dedupe-schemas` pass; every `{"$ref": "#/$defs/name"}` inside a `params`,
   * `returns` or state `schema` resolves against *this* table.
   *
   * The manifest is the schema document, so a consumer that hands one descriptor's
   * schema on alone (`describe` of a single command) must carry the defs it needs
   * with it — a sliced schema holding a dangling pointer is corrupt. Absent for the
   * apps that share nothing, which is most of them.
   */
  $defs?: Record<string, object>;
}

// ── Keybinding combos ───────────────────────────────────────────────

/** Modifier tokens a keybinding combo may carry, in canonical order. */
const KEYBINDING_MODIFIERS = ['ctrl', 'meta', 'alt', 'shift'] as const;

/**
 * Combos the OS shell owns globally, in normalized form. The shell handles
 * these before any app sees them — `DesktopSurface` at the document level, and
 * the injected contextmenu iframe script forwards them out of app iframes — so
 * an app binding one would never fire (or worse, fire *and* close the window).
 * The build rejects them; keep in sync with `iframe-scripts/contextmenu.ts`.
 *
 * Internal: reachable only through `listKeybindingIssues`, the one exported entry point.
 */
const RESERVED_KEYBINDINGS: ReadonlySet<string> = new Set([
  'shift+tab',
  'ctrl+w',
  'ctrl+r',
  'f5',
  ...Array.from({ length: 9 }, (_, i) => `ctrl+${i + 1}`),
]);

/**
 * Normalize a combo like `"Ctrl+Shift+ArrowRight"` to its canonical
 * `"ctrl+shift+arrowright"` form (lowercase, modifiers in fixed order).
 * Returns null for a combo that can never match: an unknown modifier token, a
 * missing key, or a modifier-only combo like `"Ctrl+Shift"`.
 *
 * Shared by `listKeybindingIssues` (the build gate) and `keybindingsClaimKey` (the
 * shell's runtime question), so both read a combo the same way.
 */
function normalizeKeybinding(combo: string): string | null {
  const parts = combo.split('+').map((p) => p.trim().toLowerCase());
  const key = parts.pop();
  if (!key) return null;
  if ((KEYBINDING_MODIFIERS as readonly string[]).includes(key)) return null;
  const mods = new Set<string>();
  for (const part of parts) {
    if (!(KEYBINDING_MODIFIERS as readonly string[]).includes(part)) return null;
    mods.add(part);
  }
  return [...KEYBINDING_MODIFIERS.filter((m) => mods.has(m)), key].join('+');
}

/**
 * True when any of `combos` binds `key`, whatever modifiers it carries.
 *
 * The shell asks this before acting on a global combo it would otherwise own.
 * Ctrl+W closes the topmost window, but an app that bound the `w` key at all —
 * `w`, `Ctrl+Shift+W`, `Alt+W` — has a claim on it, and a window that vanishes
 * mid-keystroke is a worse outcome than a shortcut that does nothing. Modifiers
 * are ignored deliberately: the question is who owns the key, not whether this
 * exact chord was declared (the build rejects `Ctrl+W` itself, so an app can
 * never answer that one with a yes).
 *
 * Unparseable combos are skipped — they bind nothing, and the build already
 * rejects them with a location.
 */
export function keybindingsClaimKey(combos: Iterable<string>, key: string): boolean {
  const wanted = key.toLowerCase();
  for (const combo of combos) {
    const normalized = normalizeKeybinding(combo);
    if (normalized !== null && normalized.slice(normalized.lastIndexOf('+') + 1) === wanted) {
      return true;
    }
  }
  return false;
}

/**
 * Validate a `keybindings` map against the app's declared command names.
 * Returns one issue per bad entry, keyed by the authored combo — used by both
 * protocol readers so the AST and fold paths reject identically.
 */
export function listKeybindingIssues(
  keybindings: Record<string, string>,
  commandNames: Iterable<string>,
): Array<{ combo: string; issue: string }> {
  const commands = new Set(commandNames);
  const issues: Array<{ combo: string; issue: string }> = [];
  const seen = new Map<string, string>();
  for (const [combo, command] of Object.entries(keybindings)) {
    const normalized = normalizeKeybinding(combo);
    if (normalized === null) {
      issues.push({
        combo,
        issue: `unparseable combo "${combo}" - expected "[Ctrl+][Meta+][Alt+][Shift+]Key" (KeyboardEvent.key names)`,
      });
      continue;
    }
    if (RESERVED_KEYBINDINGS.has(normalized)) {
      issues.push({
        combo,
        issue: `"${combo}" is reserved by the OS shell (Shift+Tab, Ctrl+1-9, Ctrl+W, Ctrl+R, F5)`,
      });
      continue;
    }
    const first = seen.get(normalized);
    if (first !== undefined) {
      issues.push({
        combo,
        issue: `"${combo}" duplicates "${first}" - both normalize to ${normalized}`,
      });
      continue;
    }
    seen.set(normalized, combo);
    if (!commands.has(command)) {
      issues.push({
        combo,
        issue: `bound to "${command}", which is not a declared command name (aliases do not count)`,
      });
    }
  }
  return issues;
}

// ── Command groups ──────────────────────────────────────────────────

/**
 * A command key may carry one `/`: `files/edit` is the command `edit` in the group
 * `files`. The group is a reading aid, not a namespace the runtime resolves — the whole
 * key is the command's one name everywhere (`command("files/edit")`,
 * `yaar://windows/{id}/commands/files/edit`), and there is no bare-leaf alias: `edit`
 * alone is unknown. What the group buys is a table of contents an agent can open one
 * chapter at a time (`describe({ group: "files" })`, `read(…/protocol/commands/files)`)
 * instead of a 30 KB manual it reads whole on every turn.
 */
export const COMMAND_GROUP_SEPARATOR = '/';

/** The group of a command key — `files` for `files/edit`, undefined for `ping`. */
export function commandGroupOf(key: string): string | undefined {
  const at = key.indexOf(COMMAND_GROUP_SEPARATOR);
  return at > 0 ? key.slice(0, at) : undefined;
}

/**
 * Command keys split into their groups and the ungrouped rest, each in declaration
 * order. `groups` is empty for an app that declares no grouped key — every reader that
 * renders groups falls back to its flat rendering on exactly that test.
 */
export function groupCommandKeys(keys: Iterable<string>): {
  groups: Map<string, string[]>;
  ungrouped: string[];
} {
  const groups = new Map<string, string[]>();
  const ungrouped: string[] = [];
  for (const key of keys) {
    const group = commandGroupOf(key);
    if (group === undefined) {
      ungrouped.push(key);
      continue;
    }
    const members = groups.get(group);
    if (members) members.push(key);
    else groups.set(group, [key]);
  }
  return { groups, ungrouped };
}

/**
 * Validate command keys as group paths. One issue per bad key — used by both protocol
 * readers so the AST and fold paths reject identically.
 *
 * - At most one `/`, with a name on both sides: the group is one level deep by design.
 * - A group must not share its name with an ungrouped command, because
 *   `…/commands/{name}` would then address both — a chapter and a command — and the URI
 *   is the one place the two are spelled alike.
 */
export function listCommandKeyIssues(
  keys: Iterable<string>,
): Array<{ command: string; issue: string }> {
  const all = [...keys];
  const issues: Array<{ command: string; issue: string }> = [];
  const ungrouped = new Set(all.filter((k) => !k.includes(COMMAND_GROUP_SEPARATOR)));
  for (const key of all) {
    if (!key.includes(COMMAND_GROUP_SEPARATOR)) continue;
    const parts = key.split(COMMAND_GROUP_SEPARATOR);
    if (parts.length > 2) {
      issues.push({
        command: key,
        issue: `"${key}" has more than one "/" - a command key is "name" or "group/name", one level deep`,
      });
      continue;
    }
    if (!parts[0] || !parts[1]) {
      issues.push({
        command: key,
        issue: `"${key}" needs a name on both sides of "/" - "group/name"`,
      });
      continue;
    }
    if (ungrouped.has(parts[0])) {
      issues.push({
        command: key,
        issue:
          `group "${parts[0]}" has the same name as the command "${parts[0]}" - ` +
          `".../commands/${parts[0]}" would name both; rename one`,
      });
    }
  }
  return issues;
}

// ── Replay risk ─────────────────────────────────────────────────────

/**
 * Leading verbs that name a command which appends, removes, or sends — an effect a replay
 * applies a second time. `set*` and `update*` are left out on purpose: they are the
 * commands `'always'` exists for (`setDeck`, `setAppearance` — see
 * `AppCommandReplayPolicy`), and warning on them would bury the real findings.
 */
const ONE_SHOT_COMMAND_VERB =
  /^(add|append|insert|push|create|duplicate|clone|import|upload|delete|remove|accept|reject|approve|send|post|submit|publish|install|uninstall|increment|decrement)(?=[A-Z0-9_:-]|$)/;

/**
 * Commands whose name reads as one-shot but which say nothing about replay — so they
 * replay, because an omitted policy means `'always'`. That default is right for
 * restoring a view and wrong for an app that persists the command's effect itself: every
 * remount (reload, reconnect, a second browser) re-runs the recorded `addNode` and
 * persists it again, and the copies outlive the session.
 *
 * Reads the manifest as `dist/protocol.json` has it, where an app-level
 * `defineApp({ replay })` is already folded into each command — so either level
 * answers the question, and an explicit `replay: 'always'` silences it. A name
 * heuristic, used for warnings only: the handler's body is not looked at.
 */
export function listReplayRisks<C extends { replay?: unknown }>(
  commands: Record<string, C>,
): string[] {
  return Object.entries(commands)
    .filter(([name, descriptor]) => {
      if (descriptor?.replay !== undefined) return false;
      return ONE_SHOT_COMMAND_VERB.test(name.charAt(0).toLowerCase() + name.slice(1));
    })
    .map(([name]) => name);
}

// ── PostMessage types (parent ↔ iframe) ─────────────────────────────

/**
 * Every `yaar:*` postMessage type, in one place.
 *
 * These names were declared three times over — as raw strings inside the
 * injected iframe scripts, as TS literal types below, and as a hand-written
 * union in the frontend's `iframeMessageRouter`, whose comment claimed the
 * scripts "can't participate in the type system". They import this table like
 * anything else (`make iframe-scripts` writes the names into the bundles). The
 * drift that claim allowed was already visible — `yaar:contextmenu` sat in the frontend
 * union and in two doc comments while no script posted it and no handler
 * listened for it.
 *
 * A name belongs here once something actually sends or receives it. Adding a
 * name nothing posts is how the phantom got in.
 */
export const APP_MSG = {
  // App protocol, parent → iframe request / iframe → parent response.
  manifestRequest: 'yaar:app-manifest-request',
  manifestResponse: 'yaar:app-manifest-response',
  queryRequest: 'yaar:app-query-request',
  queryResponse: 'yaar:app-query-response',
  commandRequest: 'yaar:app-command-request',
  commandResponse: 'yaar:app-command-response',
  evalRequest: 'yaar:app-eval-request',
  evalResponse: 'yaar:app-eval-response',
  describeRequest: 'yaar:app-describe-request',
  describeResponse: 'yaar:app-describe-response',
  /** Parent → iframe, fire-and-forget, just before the window is destroyed. */
  close: 'yaar:app-close',

  // Iframe → parent, fire-and-forget.
  ready: 'yaar:app-ready',
  interaction: 'yaar:app-interaction',
  event: 'yaar:app-event',
  /**
   * A link inside app content that would otherwise have navigated the app's own
   * document away, handed to the desktop to open in a window instead.
   *
   * An app frame is same-origin and unsandboxed, and no sandbox token governs a
   * frame navigating *itself* (the `allow-top-navigation` family only governs the
   * top-level context) — so a plain `<a href>` in app-rendered HTML replaced the
   * app document, every injected script with it, and the app protocol simply
   * stopped answering with no exception and no console output. The guard in
   * `iframe-scripts/app-protocol.ts` cancels that navigation and posts this.
   */
  openUrl: 'yaar:open-url',
  /**
   * Which kinds of drop this app takes over from the shell (`app.onDrop`), as `kinds`.
   * The protocol script also posts it empty when it installs: the desktop's record
   * outlives a reload, and a frame that no longer registers a hook must stop claiming
   * drops, or they would be delivered to nothing.
   */
  dropAccept: 'yaar:drop-accept',
  /**
   * OS files dropped on the frame's content that no handler of the app's own took
   * (iframe-scripts/contextmenu.ts). Drag events do not cross into an iframe, so the
   * window frame's drop handling never sees these, and an unprepared frame let the
   * browser open the file in place of the desktop.
   */
  fileDrop: 'yaar:file-drop',

  // Self-capture (iframe-scripts/capture.ts).
  captureRequest: 'yaar:capture-request',
  captureResponse: 'yaar:capture-response',

  // Pointer and keyboard forwarding out of the iframe
  // (iframe-scripts/contextmenu.ts) — events do not cross the frame boundary,
  // so the parent is told about the ones it owns.
  click: 'yaar:click',
  dragStart: 'yaar:drag-start',
  /**
   * The cursor's position inside the frame, coalesced to one post per animation
   * frame. The desktop pins a spinner to the cursor while an agent runs, and it
   * would otherwise freeze at the frame's edge for as long as the pointer is
   * inside an app.
   */
  cursorMove: 'yaar:cursor-move',
  arrowDragStart: 'yaar:arrow-drag-start',
  arrowDragMove: 'yaar:arrow-drag-move',
  arrowDragEnd: 'yaar:arrow-drag-end',
  keydown: 'yaar:keydown',
  /**
   * A drag on the frame's content that nothing inside it had a use for, handed to the
   * phone shell (`PhoneGestures`) — touches inside an iframe never reach the desktop's
   * own listeners. Sideways it is the monitor pan; downwards, from content already at its
   * top, it is the shade pull. `{ phase: 'start' | 'move' | 'end' | 'cancel', dx, dy,
   * axis: 'x' | 'y' }`, travel in screen pixels from where the finger landed: screen, not
   * client, because the pan moves the frame along with the finger. A missing `axis` is
   * `'x'`, which is all a frame loaded before the pull existed ever sends.
   */
  touchPan: 'yaar:touch-pan',
  /**
   * The phone's own text selection inside an app frame (iframe-scripts/text-selection.ts),
   * reported to the desktop, which draws the handles and the menu for it. `{ selection:
   * null }` when there is none any more, else `{ selection: { text?, start, end, bounds } }`
   * in frame client coordinates: `start`/`end` are the caret lines the handles hang from
   * (`{ x, top, bottom }`), `bounds` the range's box, and `clip`, when the text is in a
   * scroller, that scroller's box — a handle outside it is hidden. `text` is left out of a report that
   * only moved the range (a scroll), and the desktop keeps the last one.
   */
  textSelection: 'yaar:text-selection',

  // Console capture (iframe-scripts/console-capture.ts).
  console: 'yaar:console',

  // Device SDK (iframe-scripts/device-sdk.ts): the frame asks once on install, the
  // desktop answers and then pushes `{ formFactor, orientation, fullscreen, visible }` on
  // every change. `fullscreen` and `visible` are the frame's own window, so each frame gets
  // its own answer.
  deviceRequest: 'yaar:device-request',
  deviceUpdate: 'yaar:device-update',
  // Frame → desktop: `{ on }`, the app asking to put its phone card in or out of full screen.
  deviceSetFullscreen: 'yaar:device-set-fullscreen',

  /**
   * A file the app wants saved, handed to the shell because the frame's own `<a download>`
   * does nothing in YAAR's native window (`window.yaarHost`, main frame only). `{ name, mime,
   * bytes: ArrayBuffer }`, transferred. Only sent when the frame's device state reports a host
   * with `download`; the shell refuses anything past `HOST_DOWNLOAD_MAX_BYTES`.
   */
  download: 'yaar:download',

  // Parent → iframe pushes.
  notificationsUpdate: 'yaar:notifications-update',
  subscriptionUpdate: 'yaar:subscription-update',
  streamFrame: 'yaar:stream-frame',
  /**
   * A drop of a kind the app claimed with `app.onDrop` (see `dropAccept`):
   * `{ kind: 'files', files }` or `{ kind: 'text', text, source: { windowId, title } }`.
   * Sent by the desktop's `iframe-bridge/drop.ts`, instead of a gesture message to the agent.
   */
  drop: 'yaar:drop',
  /**
   * Desktop → frame, acting on the frame's text selection (see `textSelection`): `{ op:
   * 'clear' | 'selectAll' }`, or a handle drag — `{ op: 'dragStart', end: 'start' | 'end' }`,
   * `{ op: 'drag', x, y }` in frame client coordinates, `{ op: 'dragEnd' }`.
   */
  textSelectionCommand: 'yaar:text-selection-command',
} as const;

/** Largest file the shell will hand to the native host on an app's behalf (bytes cross as base64). */
export const HOST_DOWNLOAD_MAX_BYTES = 128 * 1024 * 1024;

/** Any `yaar:*` postMessage type. */
export type AppMessageType = (typeof APP_MSG)[keyof typeof APP_MSG];

export interface AppManifestRequest {
  type: typeof APP_MSG.manifestRequest;
  requestId: string;
}

export interface AppManifestResponse {
  type: typeof APP_MSG.manifestResponse;
  requestId: string;
  manifest: AppManifest | null;
  error?: string;
}

export interface AppQueryRequest {
  type: typeof APP_MSG.queryRequest;
  requestId: string;
  stateKey: string;
}

export interface AppQueryResponse {
  type: typeof APP_MSG.queryResponse;
  requestId: string;
  data: unknown;
  error?: string;
}

export interface AppCommandRequest {
  type: typeof APP_MSG.commandRequest;
  requestId: string;
  command: string;
  params?: unknown;
  /**
   * This command is being re-sent to an iframe that remounted, not issued fresh by an
   * agent. Reaches the handler as `ctx.replayed` for the rare command that wants to
   * behave differently rather than opt out wholesale via `replay: 'never'`.
   */
  replayed?: boolean;
}

export interface AppCommandResponse {
  type: typeof APP_MSG.commandResponse;
  requestId: string;
  result: unknown;
  error?: string;
}

/**
 * Evaluate an arbitrary expression inside an iframe.
 *
 * Deliberately *not* a general app-protocol capability: the server only dispatches
 * this to devtools preview windows (see `handleAppEval`). It exists so a developer
 * agent can ask a running preview a one-off question — "what is
 * document.querySelectorAll('.row').length?" — instead of the plant-a-debug-command,
 * recompile, read, remove, recompile loop that question otherwise costs.
 */
export interface AppEvalRequest {
  type: typeof APP_MSG.evalRequest;
  requestId: string;
  expression: string;
}

export interface AppEvalResponse {
  type: typeof APP_MSG.evalResponse;
  requestId: string;
  /** JSON-serialized result, size-capped with an explicit truncation marker. */
  value?: string;
  error?: string;
}

/**
 * Ask the app to document one state key or command — `describe` on a window sub-path.
 *
 * The manifest already carries a one-line `description` per key; this is for the app to
 * say something the manifest cannot, computed from what it currently holds ("this
 * collection has 412 rows; the shape of one is …"). Requested on demand only — never
 * folded into the manifest or into `describe` on the window, or every describe would
 * pay for every key.
 */
export interface AppDescribeRequest {
  type: typeof APP_MSG.describeRequest;
  requestId: string;
  target: 'state' | 'commands';
  key: string;
}

export interface AppDescribeResponse {
  type: typeof APP_MSG.describeResponse;
  requestId: string;
  /** The app's computed doc, or null when it defines no `describe()` for this key. */
  doc: string | null;
  error?: string;
}

/** Fire-and-forget notification sent to iframe before window is destroyed. */
export interface AppCloseNotification {
  type: typeof APP_MSG.close;
}

/**
 * Fire-and-forget event pushed from the iframe app to the parent (agent side).
 * Emitted via `app.emit(channel, payload)`. The parent resolves the source
 * iframe → windowId (the iframe doesn't know its own windowId).
 */
export interface AppEventMessage {
  type: typeof APP_MSG.event;
  channel: string;
  payload: unknown;
}

export type AppProtocolPostMessage =
  | AppManifestRequest
  | AppManifestResponse
  | AppQueryRequest
  | AppQueryResponse
  | AppCommandRequest
  | AppCommandResponse
  | AppEvalRequest
  | AppEvalResponse
  | AppDescribeRequest
  | AppDescribeResponse
  | AppCloseNotification
  | AppEventMessage;

// ── WebSocket event types (server ↔ client) ─────────────────────────

/** Server → Client: ask the iframe a question */
export type AppProtocolRequest =
  | { kind: 'manifest' }
  | { kind: 'query'; stateKey: string }
  | { kind: 'command'; command: string; params?: unknown; replayed?: boolean }
  | { kind: 'eval'; expression: string }
  | { kind: 'describe'; target: 'state' | 'commands'; key: string };

/** Client → Server: iframe's answer */
export type AppProtocolResponse =
  | { kind: 'manifest'; manifest: AppManifest | null; error?: string }
  | { kind: 'query'; data: unknown; error?: string }
  | { kind: 'command'; result: unknown; error?: string }
  | { kind: 'eval'; value?: string; error?: string }
  | { kind: 'describe'; doc: string | null; error?: string };
