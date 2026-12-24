/**
 * What backs an app's protocol surface in its iframe.
 *
 * Registration is internal: `defineApp()` is the only caller, through
 * `window.yaar.app.__registerApp()`. The SDK listens for postMessage requests
 * from the parent and dispatches to the registered handlers. On registration it
 * sends `yaar:app-ready` so the parent knows the app supports the protocol.
 *
 * `app.register()` used to be the public way in, and an app could call it from
 * anywhere — including a component body that remounts. That is gone: the double
 * underscore is the contract, and the public name survives only to throw a
 * message naming `defineApp` rather than a bare "not a function".
 */
import {
  APP_MSG,
  type AppCommandReplayPolicy,
  type AppManifest,
  type AppMessageType,
} from '../app-protocol.js';
import { outsideYaar } from '../dom/index.js';
import { installOnce } from './install-once.js';
import { yaarNamespace } from './prelude.js';

type Bag<T = unknown> = Record<string, T>;

interface StateEntry {
  description: string;
  schema?: object;
  handler: () => unknown;
  describe?: () => unknown;
}

interface CommandEntry {
  description: string;
  aliases?: string[];
  params?: object;
  returns?: object;
  replay?: AppCommandReplayPolicy;
  handler: (params: Bag, context: { replayed: boolean }) => unknown;
  describe?: () => unknown;
}

/** What `defineApp()` registers, once `validateRegistration` has passed it. */
interface Registration {
  appId: string;
  name: string;
  state?: Bag<StateEntry>;
  commands?: Bag<CommandEntry>;
  events?: Bag<{ description: string }>;
  keybindings?: Record<string, string>;
  $defs?: Record<string, object>;
  debug?: object | (() => unknown);
  onCapture?: () => unknown;
  onClose?: () => void;
}

interface DropHandlers {
  files?: (files: unknown[]) => unknown;
  text?: (text: string, source: unknown) => unknown;
}

/** The manual Artifact Publisher embeds in a published page. */
interface AgentDocs {
  skill?: string;
  prompt?: string;
  topics?: { name: string; description?: string; body: string }[];
}

function isThenable(value: unknown): value is Promise<unknown> {
  return !!value && typeof (value as Promise<unknown>).then === 'function';
}

function errorText(err: unknown): string {
  return String((err && (err as Error).message) || err);
}

let registration: Registration | null = null;
/** alias → canonical command name */
let aliasMap: Record<string, string> = {};

// app.onDrop's handlers, or null. The desktop learns which kinds this frame claims from
// APP_MSG.dropAccept.
let dropHandlers: DropHandlers | null = null;

// Validate the registration shape up front and throw naming the exact missing field.
// Without this, a missing appId/name/description silently becomes `undefined` in the
// manifest, and a missing handler throws a bare "handler is not a function" only when
// the state key or command is later invoked — an error that names neither the app nor
// the field. The authoring types require these fields; this makes the runtime agree.
//
// `defineApp` builds this shape, so a failure here is a defect in the definition the
// app handed it — the field names below are the registration's, and defineApp's
// `state`/`commands` keys map onto them one-for-one.
function validateRegistration(input: unknown): asserts input is Registration {
  const config = input as { [K in keyof Registration]?: unknown };
  if (!config || typeof config !== 'object') {
    throw new Error(
      '[yaar] defineApp(): registration must be an object { appId, name, state, commands }.',
    );
  }
  const problems: string[] = [];
  if (typeof config.appId !== 'string' || !config.appId) {
    problems.push('missing required field "appId" (a stable string id for this app)');
  }
  if (typeof config.name !== 'string' || !config.name) {
    problems.push('missing required field "name" (the human-readable app name)');
  }
  function checkDescriptors(bag: unknown, kind: string, needsHandler: boolean): void {
    if (bag == null) return;
    if (typeof bag !== 'object') {
      problems.push('"' + kind + '" must be an object mapping names to descriptors');
      return;
    }
    for (const key in bag) {
      if (!Object.prototype.hasOwnProperty.call(bag, key)) continue;
      const d = (bag as Bag<{ description?: unknown; handler?: unknown }>)[key];
      const at = kind + '["' + key + '"]';
      if (!d || typeof d !== 'object') {
        problems.push(
          at +
            ' must be a descriptor object' +
            (needsHandler ? ' { description, handler }' : ' { description }'),
        );
        continue;
      }
      if (typeof d.description !== 'string' || !d.description) {
        problems.push(at + ' is missing required field "description"');
      }
      if (needsHandler && typeof d.handler !== 'function') {
        problems.push(
          at +
            ' is missing required field "handler" (a function' +
            (kind === 'state' ? ' returning the state value)' : ' handling the command)'),
        );
      }
    }
  }
  checkDescriptors(config.state, 'state', true);
  checkDescriptors(config.commands, 'commands', true);
  checkDescriptors(config.events, 'events', false);
  if (
    config.debug != null &&
    typeof config.debug !== 'object' &&
    typeof config.debug !== 'function'
  ) {
    problems.push(
      '"debug" must be an object or a function returning one (it is what __debug evaluates to in a devtools preview)',
    );
  }
  if (problems.length) {
    const who =
      typeof config.appId === 'string' && config.appId ? ' for app "' + config.appId + '"' : '';
    throw new Error('[yaar] defineApp()' + who + ' is invalid:\n  - ' + problems.join('\n  - '));
  }
}

const appSurface = {
  // The public name, kept only to explain itself. An app reaching for it is either
  // pre-defineApp source or a copied snippet; either way the useful answer names the
  // replacement, which a missing property cannot do.
  register: () => {
    throw new Error(
      '[yaar] app.register() has been removed. Register with `export default defineApp({ id, name, state, commands, view })` from "@bundled/yaar" instead - it registers before it mounts and is the shape the build reads.',
    );
  },
  // defineApp's private call path. It owns registration timing outright: exactly one
  // call, at module scope, before the view mounts. That is why a second registration is
  // an unconditional error here — it can no longer be a component-body remount re-running
  // register(), only two apps (or two defineApp calls) fighting over one iframe, and
  // picking a silent winner would leave protocol.json describing an app the iframe no
  // longer runs.
  __registerApp: (config: unknown) => {
    validateRegistration(config);
    if (registration) {
      throw new Error(
        '[yaar] defineApp(): "' +
          registration.appId +
          '" is already registered in this window; "' +
          config.appId +
          '" cannot also register here. A window may host exactly one app, and defineApp() must be called exactly once at module scope.',
      );
    }
    registration = config;
    // Published on `window` because the link guard (iframe-scripts/windows-sdk.ts)
    // needs to know an app is running here — that is what separates an app from a
    // plain HTML document previewed in a window, which must keep browsing in place.
    // A cross-script boolean rather than a shared `registration`: the two scripts
    // are separate IIFEs with no module system between them.
    window.__yaarAppRegistered = true;
    // Build alias lookup map, and collect the commands this registration opts out of
    // replay for (see AppCommandDescriptor.replay). The list rides this handshake
    // instead of being read from dist/protocol.json on the server: this is the
    // registration actually running in the iframe right now, and a manifest on disk
    // (stale build, a devtools preview of edited-but-uncompiled source) can disagree
    // with it. Reading from disk would let the server replay a command this running
    // app never declared replayable, silently.
    aliasMap = {};
    const noReplay: string[] = [];
    if (config.commands) {
      for (const name in config.commands) {
        const cmd = config.commands[name];
        if (cmd.aliases) {
          for (let i = 0; i < cmd.aliases.length; i++) {
            aliasMap[cmd.aliases[i]] = name;
          }
        }
        // Every spelling, not just the canonical name. The server records a command
        // request under whatever name the agent called it by, and it has no alias table
        // to canonicalize with — the alias map never leaves this iframe. Sending only
        // the canonical name would let `command("newMemo")` replay an addMemo that
        // `command("addMemo")` correctly skips, which is the exact double-apply the
        // policy exists to prevent.
        if (cmd.replay === 'never') {
          noReplay.push(name);
          if (cmd.aliases) {
            for (let a = 0; a < cmd.aliases.length; a++) noReplay.push(cmd.aliases[a]);
          }
        }
      }
    }
    // Custom capture: the capture helper checks this provider before taking
    // its default window screenshot (see iframe-scripts/capture.ts).
    if (typeof config.onCapture === 'function') {
      window.__yaarCaptureProvider = config.onCapture;
    }
    // Notify parent that this app supports the protocol. noReplay is omitted rather
    // than sent empty so today's frames stay byte-identical for apps that opt nothing out.
    const readyMsg: Bag = { type: APP_MSG.ready, appId: config.appId };
    if (noReplay.length) readyMsg.noReplay = noReplay;
    window.parent.postMessage(readyMsg, '*');
  },
  sendInteraction: (
    description: string | (Bag & { instructions?: string; toMonitor?: boolean }),
  ) => {
    let content: string;
    let instructions: string | undefined;
    let toMonitor: boolean | undefined;
    if (typeof description === 'string') {
      content = description;
    } else {
      instructions = description.instructions;
      toMonitor = description.toMonitor;
      const payload: Bag = {};
      for (const k in description) {
        if (k !== 'instructions' && k !== 'toMonitor') payload[k] = description[k];
      }
      content = JSON.stringify(payload);
    }
    window.parent.postMessage(
      {
        type: APP_MSG.interaction,
        content: content,
        instructions: instructions,
        toMonitor: !!toMonitor,
      },
      '*',
    );
  },
  emit: (channel: string, payload: unknown, opts?: { wakeAgent?: boolean }) => {
    // Fire-and-forget event on a declared channel. Delivered only to agents
    // that subscribed to this channel; undeclared channels are dropped server-side.
    // `wakeAgent` additionally wakes this app's OWN agent — but only one that is
    // already running, so an event never conjures an agent nobody asked for.
    if (typeof channel !== 'string' || !channel) return;
    window.parent.postMessage(
      {
        type: APP_MSG.event,
        channel: channel,
        payload: payload,
        wakeAgent: !!(opts && opts.wakeAgent),
      },
      '*',
    );
  },
  // Take drops on this window over from the desktop. The claim is announced up front
  // rather than asked for per drop, so the desktop decides between this app and the
  // agent with no round trip — and a kind with no handler is never claimed.
  onDrop: (handlers: DropHandlers | null) => {
    dropHandlers = handlers && typeof handlers === 'object' ? handlers : null;
    const kinds: string[] = [];
    if (dropHandlers && typeof dropHandlers.files === 'function') kinds.push('files');
    if (dropHandlers && typeof dropHandlers.text === 'function') kinds.push('text');
    window.parent.postMessage({ type: APP_MSG.dropAccept, kinds: kinds }, '*');
  },
};

// State and commands are separate lookups, so a name used against the wrong one
// fails with a bare "Unknown command: compileState" that says nothing about where
// the name actually lives. An agent reading that concludes the app is broken, or
// guesses another name. Point at the right verb instead, and otherwise list what
// this app does register so the next call can be right.
function memberNames(bag: object | undefined): string[] {
  const out: string[] = [];
  if (bag) {
    for (const k in bag) out.push(k);
  }
  return out.sort();
}

const MAX_LISTED_NAMES = 40;

function editDistance(a: string, b: string): number {
  let prev: number[] = [];
  for (let j = 0; j <= b.length; j++) prev.push(j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur.push(
        Math.min(
          prev[j] + 1,
          cur[j - 1] + 1,
          prev[j - 1] + (a.charAt(i - 1) === b.charAt(j - 1) ? 0 : 1),
        ),
      );
    }
    prev = cur;
  }
  return prev[b.length];
}

// The likeliest intended name for a miss, or null. A long list is the wrong answer to
// a typo: `undoEdit` against 63 commands wants "Did you mean undo?", not a scan. Close
// by edit distance (case-insensitive), or one name containing the other — the usual
// shape of a guessed verb suffix.
function nearestName(name: string, candidates: string[]): string | null {
  const lower = String(name).toLowerCase();
  let best: string | null = null;
  let bestScore = Infinity;
  for (let i = 0; i < candidates.length; i++) {
    const c = candidates[i],
      lc = c.toLowerCase();
    const d = editDistance(lower, lc);
    const near = d <= Math.max(2, Math.floor(Math.min(lower.length, lc.length) / 3));
    const contains =
      Math.min(lower.length, lc.length) >= 3 &&
      (lower.indexOf(lc) !== -1 || lc.indexOf(lower) !== -1);
    if (!near && !contains) continue;
    if (d < bestScore) {
      best = c;
      bestScore = d;
    }
  }
  return best;
}

function didYouMean(name: string, candidates: string[]): string {
  const hit = nearestName(name, candidates);
  return hit ? ' Did you mean "' + hit + '"?' : '';
}

function memberError(kind: 'command' | 'state', name: string): string {
  const isCmd = kind === 'command';
  const label = isCmd ? 'Unknown command: ' + name : 'Unknown state key: ' + name;
  if (!registration) return label + '. No app is registered in this window.';
  const otherBag: Bag | undefined = isCmd ? registration.state : registration.commands;
  let otherName = name;
  if (!isCmd && aliasMap[name]) otherName = aliasMap[name];
  if (otherBag && otherBag[otherName]) {
    return isCmd
      ? label +
          '. "' +
          name +
          '" is a state key, not a command - read it with query("' +
          name +
          '").'
      : label +
          '. "' +
          name +
          '" is a command, not a state key - run it with command("' +
          name +
          '").';
  }
  const own = memberNames(isCmd ? registration.commands : registration.state);
  // A command group's name (`files` of `files/edit`) is not a command: say so and
  // name the group's commands, rather than burying them in the full list.
  if (isCmd) {
    const members: string[] = [];
    for (let g = 0; g < own.length; g++) {
      if (own[g].indexOf(name + '/') === 0) members.push(own[g]);
    }
    if (members.length) {
      return (
        label +
        '. "' +
        name +
        '" is a command group, not a command - run one of its ' +
        'commands by its full name: ' +
        members.join(', ')
      );
    }
  }
  const noun = isCmd ? 'commands' : 'state keys';
  if (!own.length) return label + '. This app registers no ' + noun + '.';
  let shown = own.slice(0, MAX_LISTED_NAMES).join(', ');
  if (own.length > MAX_LISTED_NAMES) {
    shown +=
      ', ... (' +
      (own.length - MAX_LISTED_NAMES) +
      ' more of ' +
      own.length +
      ' - describe() lists them all)';
  }
  return label + '.' + didYouMean(name, own) + ' Available ' + noun + ': ' + shown;
}

// A command's `params` JSON Schema is what the agent is shown in the manifest, but
// nothing checked a call against it: an undeclared key was dropped in silence and a
// missing required one arrived as undefined. The handler then failed somewhere
// downstream with a message about its own logic — devtools' files/copy called with
// {source, destination} read from/to as undefined and reported "Source and
// destination are the same path", which names neither the wrong key nor the right
// one. Name the actual mistake here, where the schema is.
function paramsError(cmdName: string, descriptor: CommandEntry, params: Bag): string | null {
  const schema =
    descriptor &&
    (descriptor.params as
      { properties?: object; required?: unknown; additionalProperties?: unknown } | undefined);
  if (!schema || typeof schema !== 'object') return null;
  const props = schema.properties;
  if (!props || typeof props !== 'object') return null;
  const owns = (bag: object, k: string) => Object.prototype.hasOwnProperty.call(bag, k);

  // A string or array would enumerate as indices below and report "unknown param: 0, 1, 2".
  if (typeof params !== 'object' || params === null || Array.isArray(params)) {
    return (
      cmdName +
      ': params must be an object, received ' +
      (Array.isArray(params) ? 'an array' : typeof params) +
      '.'
    );
  }

  const missing: string[] = [];
  const required: string[] = Array.isArray(schema.required) ? schema.required : [];
  for (let i = 0; i < required.length; i++) {
    if (params[required[i]] === undefined) missing.push(required[i]);
  }

  // additionalProperties: true is the explicit opt-out, for a command that forwards
  // a free-form bag on to another layer.
  const unknown: string[] = [];
  if (schema.additionalProperties !== true) {
    for (const k in params) {
      if (owns(params, k) && !owns(props, k)) unknown.push(k);
    }
  }

  if (!missing.length && !unknown.length) return null;

  const parts: string[] = [];
  if (missing.length) parts.push('missing required param: ' + missing.join(', '));
  const accepted = memberNames(props);
  if (unknown.length) {
    const hints: string[] = [];
    for (let u = 0; u < unknown.length; u++) {
      const hit = nearestName(unknown[u], accepted);
      if (hit && !owns(params, hit)) hints.push(unknown[u] + ' -> ' + hit);
    }
    parts.push(
      'unknown param: ' +
        unknown.join(', ') +
        (hints.length ? ' (did you mean ' + hints.join(', ') + '?)' : ''),
    );
  }
  return (
    cmdName +
    ': ' +
    parts.join('; ') +
    '. Accepted params: ' +
    (accepted.length ? accepted.join(', ') : '(none)') +
    (required.length ? ' (required: ' + required.join(', ') + ')' : '') +
    '.'
  );
}

/**
 * Put `__debug` on the global an eval expression runs against: what the app's
 * `defineApp({ debug })` declared — the object, or the function's return, re-read
 * on every access so a reference the app later replaces is never served stale.
 *
 * The bundle is an ES module, so without this an eval sees none of the app's own
 * bindings. Installed lazily, from the eval handler, because eval is the gate: the
 * server only sends one to a devtools preview (handleAppEval), so a deployed window
 * never gets the global and the hook costs it nothing but the declaration.
 */
function installDebugGlobal(): void {
  if (Object.prototype.hasOwnProperty.call(window, '__debug')) return;
  Object.defineProperty(window, '__debug', {
    configurable: true,
    get: () => {
      const hook = registration && registration.debug;
      if (hook == null) {
        throw new Error(
          registration
            ? '__debug: app "' +
                registration.appId +
                '" declares no debug hook. Add defineApp({ debug: () => ({ ...the module values to inspect }) }) and recompile.'
            : '__debug: the app has not registered (defineApp never ran, or threw before registering).',
        );
      }
      return typeof hook === 'function' ? hook() : hook;
    },
  });
}

// Max serialized eval result, in characters. A result bigger than this is almost
// always an accident (returning `document` or a whole store), and shipping it
// through the agent's context costs far more than it explains.
const MAX_EVAL_CHARS = 16384;

/**
 * Serialize an eval result to a string the agent can read.
 *
 * Structured-clone cannot carry DOM nodes or functions, so serialize here rather
 * than postMessage-ing the raw value — a returned element would otherwise fail the
 * clone and surface as an opaque bridge error instead of an answer.
 */
function serializeEvalValue(value: unknown): string {
  let text: string | undefined;
  try {
    if (value === undefined) text = 'undefined';
    else if (typeof value === 'function') text = String(value);
    else if (typeof Node !== 'undefined' && value instanceof Node)
      text = String((value as Element).outerHTML || value.nodeName);
    else text = JSON.stringify(value, null, 2);
    // JSON.stringify returns undefined for symbols and the like.
    if (text === undefined) text = String(value);
  } catch {
    // Circular structures and getters that throw land here.
    try {
      text = String(value);
    } catch {
      text = '[unserializable value]';
    }
  }
  if (text.length > MAX_EVAL_CHARS) {
    text =
      text.slice(0, MAX_EVAL_CHARS) +
      '\n... [truncated: ' +
      text.length +
      ' chars total, ' +
      MAX_EVAL_CHARS +
      ' shown]';
  }
  return text;
}

/**
 * Values structured clone carries natively that a generic property copy would
 * wreck — a Date would come out `{}`, a typed array a bag of numeric keys. The
 * copy below hands these through untouched.
 */
function isCloneBuiltin(v: unknown): boolean {
  return (
    (typeof Date !== 'undefined' && v instanceof Date) ||
    (typeof RegExp !== 'undefined' && v instanceof RegExp) ||
    (typeof ArrayBuffer !== 'undefined' && (v instanceof ArrayBuffer || ArrayBuffer.isView(v))) ||
    (typeof Blob !== 'undefined' && v instanceof Blob) ||
    (typeof File !== 'undefined' && v instanceof File) ||
    (typeof ImageData !== 'undefined' && v instanceof ImageData) ||
    (typeof Error !== 'undefined' && v instanceof Error)
  );
}

const MAX_PLAIN_DEPTH = 64;

/**
 * A structured-clone-safe deep copy of a reply payload.
 *
 * Reads every value through its own accessors, which is exactly what unwraps a
 * solid-js store: a value read off a store is a **Proxy**, and clone runs over
 * internal slots rather than proxy traps, so it refuses one no matter how plain
 * the data underneath is. Cycles and shared references survive via the seen
 * lists. Functions, symbols and DOM nodes cannot cross at all and are recorded
 * in `dropped` so the caller can say what went missing.
 */
function plainifyPayload(payload: unknown): { value: unknown; dropped: string[] } {
  const srcs: unknown[] = [];
  const outs: unknown[] = [];
  const dropped: string[] = [];
  function at(path: string, k: string): string {
    return path ? path + '.' + k : String(k);
  }
  function walk(v: unknown, path: string, depth: number): unknown {
    if (v === null) return null;
    if (typeof v === 'function' || typeof v === 'symbol') {
      dropped.push(path + ' (' + typeof v + ')');
      return undefined;
    }
    if (typeof v !== 'object') return v;
    if (typeof Node !== 'undefined' && v instanceof Node) {
      dropped.push(path + ' (DOM ' + (v.nodeName || 'node') + ')');
      return undefined;
    }
    if (isCloneBuiltin(v)) return v;
    if (depth > MAX_PLAIN_DEPTH) {
      dropped.push(path + ' (nested deeper than ' + MAX_PLAIN_DEPTH + ' levels)');
      return undefined;
    }
    const seenAt = srcs.indexOf(v);
    if (seenAt !== -1) return outs[seenAt];
    // Recorded before descending, so a cycle finds the copy it is part of.
    const remember = <T>(copy: T): T => {
      srcs.push(v);
      outs.push(copy);
      return copy;
    };
    if (Array.isArray(v)) {
      const copy = remember<unknown[]>([]);
      for (let i = 0; i < v.length; i++) copy.push(walk(v[i], path + '[' + i + ']', depth + 1));
      return copy;
    }
    if (typeof Map !== 'undefined' && v instanceof Map) {
      const copy = remember(new Map<unknown, unknown>());
      v.forEach((val, key) => {
        copy.set(
          walk(key, at(path, '<key>'), depth + 1),
          walk(val, at(path, String(key)), depth + 1),
        );
      });
      return copy;
    }
    if (typeof Set !== 'undefined' && v instanceof Set) {
      const copy = remember(new Set<unknown>());
      v.forEach((val) => {
        copy.add(walk(val, at(path, '<value>'), depth + 1));
      });
      return copy;
    }
    const copy = remember<Bag>({});
    // Object.keys, not for..in: own enumerable keys are exactly what structured
    // clone copies, and a hostile proxy's ownKeys trap can throw — which has to
    // cost this one value, not the whole reply.
    let keys: string[] = [];
    try {
      keys = Object.keys(v);
    } catch {
      dropped.push((path || '(reply)') + ' (keys unreadable)');
    }
    for (const k of keys) {
      let got: unknown;
      try {
        got = (v as Bag)[k];
      } catch {
        dropped.push(at(path, k) + ' (getter threw)');
        continue;
      }
      copy[k] = walk(got, at(path, k), depth + 1);
    }
    return copy;
  }
  return { value: walk(payload, '', 0), dropped: dropped };
}

const MAX_REPORTED_PATHS = 5;

/**
 * Narrow a clone failure to the exact fields that caused it.
 *
 * `DataCloneError` names nothing — "[object Object] could not be cloned" is the
 * whole message, with no field, key or path, and a Proxy, a Date-like class, a
 * function and a DOM node all fail identically. This probes with structuredClone
 * from the root down and prunes every subtree that clones cleanly, so the walk
 * costs about what the damage costs rather than what the payload costs, and it
 * only ever runs after postMessage has already thrown.
 */
function uncloneablePaths(payload: unknown): string[] {
  if (typeof structuredClone !== 'function') return [];
  const found: string[] = [];
  const seen: unknown[] = [];
  function classify(v: unknown): string {
    const t = typeof v;
    if (t === 'function' || t === 'symbol') return t;
    if (v && typeof Node !== 'undefined' && v instanceof Node)
      return 'DOM ' + (v.nodeName || 'node');
    if (v && t === 'object') {
      // Every part clones but the whole does not: the signature of a Proxy, which
      // is what reading a solid-js store gives you.
      return 'Proxy - a solid-js store value reads as one; unwrap() it or return a plain copy';
    }
    return t;
  }
  function probe(v: unknown, path: string, depth: number): void {
    if (found.length >= MAX_REPORTED_PATHS) return;
    try {
      structuredClone(v);
      return;
    } catch {
      // Somewhere in here.
    }
    const before = found.length;
    const isNode = typeof Node !== 'undefined' && v instanceof Node;
    if (
      v &&
      typeof v === 'object' &&
      !isNode &&
      depth < MAX_PLAIN_DEPTH &&
      seen.indexOf(v) === -1
    ) {
      seen.push(v);
      if (Array.isArray(v)) {
        for (let i = 0; i < v.length && found.length < MAX_REPORTED_PATHS; i++) {
          probe(v[i], path + '[' + i + ']', depth + 1);
        }
      } else {
        let keys: string[] = [];
        try {
          keys = Object.keys(v);
        } catch {
          // the value itself is reported below
        }
        for (const k of keys) {
          if (found.length >= MAX_REPORTED_PATHS) break;
          const where = path ? path + '.' + k : k;
          let child: unknown;
          try {
            child = (v as Bag)[k];
          } catch {
            found.push(where + ' (getter threw)');
            continue;
          }
          probe(child, where, depth + 1);
        }
      }
    }
    // Nothing inside it explained the failure, so the value itself is the answer.
    if (found.length === before)
      found.push((path || '(the whole reply)') + ' (' + classify(v) + ')');
  }
  probe(payload, '', 0);
  return found;
}

/**
 * Post one frame to the parent, recovering from a structured-clone refusal.
 *
 * Returning store state from a state getter or a command handler is the obvious
 * thing to write against the stack YAAR recommends, and it is always wrong — so
 * three bundled apps grew their own hand-maintained plain-copy helper for it.
 * That belongs here instead. The plainify is on the throw path rather than on
 * every reply: it costs nothing when the payload was already cloneable, and it
 * cannot downgrade the Dates, Maps and typed arrays that cross fine today.
 *
 * Returns null when the frame crossed, or a message naming what stopped it.
 */
function postToParent(payload: object): string | null {
  try {
    window.parent.postMessage(payload, '*');
    return null;
  } catch (err) {
    let plain: ReturnType<typeof plainifyPayload>;
    try {
      plain = plainifyPayload(payload);
      window.parent.postMessage(plain.value, '*');
    } catch {
      const paths = uncloneablePaths(payload);
      return String(err) + (paths.length ? ' Offending value(s): ' + paths.join(', ') + '.' : '');
    }
    if (plain.dropped.length) {
      // The reply did cross, but lighter than the app wrote it. Silence here would
      // read as a handler bug in whatever consumes the missing field.
      try {
        console.warn(
          '[yaar] app protocol reply carried values structured clone cannot transfer, ' +
            'so they were dropped: ' +
            plain.dropped.join(', '),
        );
      } catch {
        // a console the app broke
      }
    }
    return null;
  }
}

// Every answer this SDK sends is the same frame — a type, the requestId it is
// answering, and one payload — so it is written once here rather than at each
// of the dozen return points below. Returns null on success, or the reason the
// frame could not be sent.
function reply(type: AppMessageType, requestId: string, payload: Bag): string | null {
  payload.type = type;
  payload.requestId = requestId;
  return postToParent(payload);
}

/**
 * Run `produce` and answer with whatever it does: return a value, return a
 * thenable, or throw. `key` is the field the value lands in ('data' for a
 * query, 'result' for a command); a failure sends that key as null plus an
 * `error` string, which is the shape the parent bridge reads.
 *
 * The try wraps the reply as well as the call, not just the call: a handler
 * returning something structured-clone cannot carry makes postMessage itself
 * throw, and that has to come back as an error rather than as silence the
 * parent can only wait out. `postToParent` recovers most of those by plainifying
 * (a solid-js store proxy is the common case); `fail` below answers the rest
 * with a message that names the field, which `String(err)` alone never did.
 */
function settle(
  type: AppMessageType,
  requestId: string,
  key: string,
  produce: () => unknown,
  mapValue?: (value: unknown) => unknown,
): void {
  function succeed(value: unknown): void {
    const p: Bag = {};
    p[key] = mapValue ? mapValue(value) : value;
    const unsent = reply(type, requestId, p);
    if (unsent) fail(unsent);
  }
  function fail(err: unknown): void {
    const p: Bag = {};
    p[key] = null;
    p.error = String(err);
    reply(type, requestId, p);
  }
  try {
    const out = produce();
    if (isThenable(out)) out.then(succeed).catch(fail);
    else succeed(out);
  } catch (err) {
    fail(err);
  }
}

// Strip handlers, expose only descriptions + schemas.
function buildManifest(registration: Registration): AppManifest {
  const manifest: AppManifest = {
    appId: registration.appId,
    name: registration.name,
    state: {},
    commands: {},
  };
  if (registration.events) {
    manifest.events = {};
    for (const evKey in registration.events) {
      manifest.events[evKey] = { description: registration.events[evKey].description };
    }
  }
  if (registration.keybindings) manifest.keybindings = registration.keybindings;
  // The table every `{"$ref": "#/$defs/x"}` in the schemas below resolves against.
  // This builder copies field by field, so a manifest served without it would hand
  // agents schemas full of pointers into nothing.
  if (registration.$defs) manifest.$defs = registration.$defs;
  if (registration.state) {
    for (const key in registration.state) {
      const s = registration.state[key];
      manifest.state[key] = { description: s.description };
      if (s.schema) manifest.state[key].schema = s.schema;
    }
  }
  if (registration.commands) {
    for (const key in registration.commands) {
      const c = registration.commands[key];
      manifest.commands[key] = { description: c.description };
      if (c.aliases) manifest.commands[key].aliases = c.aliases;
      if (c.params) manifest.commands[key].params = c.params;
      if (c.returns) manifest.commands[key].returns = c.returns;
      if (c.replay) manifest.commands[key].replay = c.replay;
    }
  }
  return manifest;
}

function direct(produce: () => unknown): Promise<unknown> {
  return new Promise((resolve) => {
    resolve(produce());
  });
}
function rejectWith(message: string): Promise<never> {
  return Promise.reject(new Error(message));
}
function agentDocs(): AgentDocs | null {
  try {
    const el = document.getElementById('yaar-app-agent-docs');
    return el ? JSON.parse(el.textContent || 'null') : null;
  } catch {
    return null;
  }
}
/**
 * The protocol without a desktop: `window.yaarApp`, for a page running outside YAAR.
 *
 * Every request below arrives by postMessage from YAAR's desktop, and every answer goes
 * back up to it. A page published as a claude.ai Artifact (Artifact Publisher) has no
 * desktop, and the agent in a claude.ai conversation gets the page's HTML and runs it in
 * its own headless browser, where the page is the top window and nothing sends those
 * requests. With no way in, it clicked through the UI and got lost in it.
 *
 * Same lookups and params checks as the bridge, so a mistake is named the same way.
 * Each call returns a Promise and rejects with the message the bridge would have sent
 * as `error`. Installed only outside YAAR (`outsideYaar()`: a claude.ai viewer's
 * frame, or a top window with no iframe token), so an app inside YAAR keeps the one door
 * the server gates.
 *
 * `docs()` serves the manual YAAR's app agent reads (agent/SKILL.md, agent/prompt.md,
 * agent/docs/*.md), which Artifact Publisher embeds as JSON in
 * `<script id="yaar-app-agent-docs">`. Without it a page has only the manifest.
 */
function standaloneSurface() {
  return {
    /** Every state key and command with its JSON schemas, or null before registration. */
    manifest: () => {
      return registration ? buildManifest(registration) : null;
    },
    state: (key: string) => {
      if (key === '__console') return Promise.resolve(window.__YAAR_CONSOLE || []);
      const entry = registration?.state?.[key];
      if (!entry) return rejectWith(memberError('state', key));
      return direct(() => entry.handler());
    },
    command: (name: string, params?: Bag) => {
      const cmdName = aliasMap[name] || name;
      const entry = registration?.commands?.[cmdName];
      if (!entry) return rejectWith(memberError('command', name));
      const cmdParams = params || {};
      const badParams = paramsError(cmdName, entry, cmdParams);
      if (badParams) return rejectWith(badParams);
      return direct(() => entry.handler(cmdParams, { replayed: false })).then((v) =>
        v === undefined ? null : v,
      );
    },
    /**
     * The app's own doc for one command or state key (a command wins a shared name),
     * falling back to its manifest description when it defines no describe().
     */
    describe: (key: string) => {
      if (!registration) return rejectWith('No app is registered in this window.');
      const cmdName = aliasMap[key] || key;
      const entry =
        (registration.commands && registration.commands[cmdName]) ||
        (registration.state && registration.state[key]);
      if (!entry) return rejectWith(memberError('command', key));
      const { describe } = entry;
      if (typeof describe !== 'function') return Promise.resolve(entry.description || null);
      return direct(() => describe.call(entry)).then((v) => {
        return v == null ? entry.description || null : String(v);
      });
    },
    /**
     * No name: { skill, prompt, topics: [{ name, description }] }, the manual and the
     * index of its topics. A name: that topic's markdown. Null when nothing is embedded.
     */
    docs: (name?: string | null) => {
      const d = agentDocs();
      if (!d) return Promise.resolve(null);
      const topics = d.topics || [];
      if (name === undefined || name === null || name === '') {
        return Promise.resolve({
          skill: d.skill || null,
          prompt: d.prompt || null,
          topics: topics.map((t) => ({ name: t.name, description: t.description })),
        });
      }
      for (let i = 0; i < topics.length; i++) {
        if (topics[i].name === name) return Promise.resolve(topics[i].body);
      }
      return rejectWith(
        'No docs topic "' +
          name +
          '". Topics: ' +
          (topics.map((t) => t.name).join(', ') || '(none)') +
          '.',
      );
    },
  };
}

export function install(): void {
  if (!installOnce('__yaarAppProtocolInstalled')) return;
  // Restated empty on every install: the desktop's record outlives a reload, and a frame
  // that stopped registering a hook must stop claiming drops, or they would be delivered
  // to nothing.
  window.parent.postMessage({ type: APP_MSG.dropAccept, kinds: [] }, '*');
  yaarNamespace().app = appSurface;
  if (outsideYaar() && !Object.prototype.hasOwnProperty.call(window, 'yaarApp')) {
    window.yaarApp = standaloneSurface();
  }
  window.addEventListener('message', onMessage);
}

function onMessage(e: MessageEvent): void {
  if (!e.data || !e.data.type) return;
  const msg = e.data;
  const requestId = msg.requestId;

  // Arbitrary expression evaluation. Reaching this handler at all means the server
  // already checked the window is a devtools preview (handleAppEval) — the iframe
  // cannot verify that itself, so the gate lives on the side that knows.
  if (msg.type === APP_MSG.evalRequest) {
    // Not settle(): an eval failure sends `error` alone, with no null-valued
    // companion key, and its message is unwrapped from the Error rather than
    // stringified whole.
    const answerEval = (payload: Bag) => {
      reply(APP_MSG.evalResponse, requestId, payload);
    };
    const evalFailed = (err: unknown) => {
      answerEval({ error: errorText(err) });
    };
    try {
      installDebugGlobal();
      // Indirect eval: runs in global scope, so the expression sees the app's
      // globals rather than this function's locals.
      const out: unknown = (0, eval)(msg.expression);
      if (isThenable(out)) {
        out
          .then((v) => {
            answerEval({ value: serializeEvalValue(v) });
          })
          .catch(evalFailed);
      } else {
        answerEval({ value: serializeEvalValue(out) });
      }
    } catch (err) {
      evalFailed(err);
    }
    return;
  }

  if (msg.type === APP_MSG.close) {
    if (registration && typeof registration.onClose === 'function') {
      try {
        registration.onClose();
      } catch {
        // the window is going either way
      }
    }
    return;
  }

  // A drop of a kind this frame claimed with app.onDrop. The handler is looked up again
  // rather than trusted from the claim: it may have been replaced or cleared since the
  // desktop read it. A failing handler is logged and not re-sent to the agent — the app
  // claimed the drop, so a second recipient would be a surprise, not a fallback.
  if (msg.type === APP_MSG.drop) {
    if (msg.kind !== 'files' && msg.kind !== 'text') return;
    const handlers = dropHandlers;
    if (!handlers || typeof handlers[msg.kind as 'files' | 'text'] !== 'function') return;
    const dropFailed = (err: unknown) => {
      console.error('[yaar] app.onDrop ' + msg.kind + ' handler failed', err);
    };
    try {
      const dropOut =
        msg.kind === 'files'
          ? handlers.files!(Array.from(msg.files || []))
          : handlers.text!(String(msg.text || ''), msg.source || null);
      if (isThenable(dropOut)) dropOut.then(null, dropFailed);
    } catch (err) {
      dropFailed(err);
    }
    return;
  }

  if (msg.type === APP_MSG.manifestRequest) {
    if (!registration) {
      reply(APP_MSG.manifestResponse, requestId, { manifest: null, error: 'No app registered' });
      return;
    }
    reply(APP_MSG.manifestResponse, requestId, { manifest: buildManifest(registration) });
    return;
  }

  if (msg.type === APP_MSG.queryRequest) {
    // Reserved built-in state key: expose the console-capture buffer without
    // requiring the app to register. Lets tooling (e.g. devtools) read a preview
    // app's console output over the app protocol.
    if (msg.stateKey === '__console') {
      reply(APP_MSG.queryResponse, requestId, { data: window.__YAAR_CONSOLE || [] });
      return;
    }
    const entry = registration?.state?.[msg.stateKey];
    if (!entry) {
      reply(APP_MSG.queryResponse, requestId, {
        data: null,
        error: memberError('state', msg.stateKey),
      });
      return;
    }
    settle(APP_MSG.queryResponse, requestId, 'data', () => entry.handler());
    return;
  }

  if (msg.type === APP_MSG.commandRequest) {
    let cmdName = msg.command;
    // Resolve alias to canonical command name
    if (aliasMap[cmdName]) cmdName = aliasMap[cmdName];
    const entry = registration?.commands?.[cmdName];
    if (!entry) {
      reply(APP_MSG.commandResponse, requestId, {
        result: null,
        error: memberError('command', msg.command),
      });
      return;
    }
    // A command whose params are all optional is normally called with none at all, and
    // postMessage then delivers no params at all. Handed straight to the handler, the
    // first property read threw "Cannot read properties of undefined" — an error naming
    // neither the command nor the app, so it reads like a bug in the app's own code.
    // No params is an empty bag of params.
    const cmdParams = msg.params || {};
    const badParams = paramsError(cmdName, entry, cmdParams);
    if (badParams) {
      reply(APP_MSG.commandResponse, requestId, { result: null, error: badParams });
      return;
    }
    // A command that acts but returns nothing is normal (play, stop, ...). Send
    // null rather than undefined: postMessage drops undefined-valued keys, and the
    // parent bridge reads a response carrying neither result nor error as malformed.
    const asResult = (data: unknown) => (data === undefined ? null : data);
    settle(
      APP_MSG.commandResponse,
      requestId,
      'result',
      () => {
        // The handler's second argument is context, not another param: a command replayed
        // at a remounted iframe is indistinguishable from a fresh call otherwise, and a
        // handler that wants replay-aware behavior instead of a blanket replay: 'never'
        // has no way to tell them apart.
        return entry.handler(cmdParams, { replayed: !!msg.replayed });
      },
      asResult,
    );
    return;
  }

  // Per-key describe. Answers with the app's computed doc for one state key or
  // command, or `null` when the app defines no describe() for it — the server then
  // falls back to the manifest's static description, which is a real answer rather
  // than a missing one. Only a key that does not exist is an error.
  if (msg.type === APP_MSG.describeRequest) {
    const table: Bag<StateEntry | CommandEntry> | undefined =
      msg.target === 'state' ? registration?.state : registration?.commands;
    let describeKey = msg.key;
    if (msg.target === 'commands' && aliasMap[describeKey]) describeKey = aliasMap[describeKey];
    if (!table || !table[describeKey]) {
      reply(APP_MSG.describeResponse, requestId, {
        doc: null,
        error: memberError(msg.target === 'state' ? 'state' : 'command', msg.key),
      });
      return;
    }
    const entry = table[describeKey];
    const { describe } = entry;
    if (typeof describe !== 'function') {
      reply(APP_MSG.describeResponse, requestId, { doc: null });
      return;
    }
    settle(
      APP_MSG.describeResponse,
      requestId,
      'doc',
      () => describe.call(entry),
      (v) => (v == null ? null : String(v)),
    );
    return;
  }
}
