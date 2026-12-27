/**
 * Environment bootstrap — the one module that reads `.env` into `process.env`.
 *
 * Every other module under `config/` imports from here, so `loadRootEnv()` has already
 * run by the time any environment-derived constant is evaluated, regardless of which
 * consumer imported `../config.js` first. Do not read `process.env` for a module-level
 * constant anywhere that does not (transitively) import this file.
 */

import { basename, join, dirname } from 'path';
import { homedir } from 'os';
import { existsSync, readFileSync } from 'fs';

/**
 * An integer env var, or `defaultValue` when it is unset or not a number. Falling back
 * rather than returning `NaN` matters: `MAX_AGENTS=abc` would otherwise reach the limiter
 * as a limit that every comparison fails against.
 */
export function getEnvInt(key: string, defaultValue: number): number {
  const parsed = parseInt(process.env[key] ?? '', 10);
  return Number.isFinite(parsed) ? parsed : defaultValue;
}

/**
 * A tri-state boolean env var: `1` forces on, `0` forces off, anything else (including
 * unset) falls back to `defaultValue` — which is itself often platform-dependent (Android
 * vs. not). Explicit beats derived either way, so a forced `0` still wins on a platform
 * whose default would have been on, and a forced `1` still wins where it would have been off.
 */
export function envFlag(key: string, defaultValue: boolean): boolean {
  const flag = process.env[key];
  if (flag === '1') return true;
  if (flag === '0') return false;
  return defaultValue;
}

// __YAAR_BUNDLED is injected at compile time via bun build --define
declare const __YAAR_BUNDLED: boolean | undefined;
export const IS_BUNDLED_EXE = typeof __YAAR_BUNDLED !== 'undefined' && __YAAR_BUNDLED;

/**
 * Directory of this module.
 *
 * `import.meta.dir`, never `fileURLToPath(import.meta.url)`. A CommonJS `--bytecode` build
 * bakes both of those to the **build machine's** source directory — the same root cause
 * `exe-assets.ts` probes its way around. The exe is ESM bytecode now, which keeps them on the
 * virtual mount, but the rule stands: drop `--format=esm` and the bake comes back. As a bare
 * path string that is merely a directory which does not exist, and costs nothing: the exe
 * hangs every path it needs off `process.execPath` (PROJECT_ROOT, just below), and only
 * the dev branch reads this. As a *URL* it is fatal on Windows, and was — the release
 * workflow cross-compiles all five targets on Linux, so the shipped Windows binary carried
 * `file:///home/runner/...`, `fileURLToPath` refuses a Windows path with no drive letter,
 * and v0.20.2 died of ERR_INVALID_FILE_URL_PATH on its first import, before `main()` ran.
 */
const __dirname = import.meta.dir;

/**
 * The macOS `.app` the exe is running from — `…/YAAR.app` for an executable at
 * `…/YAAR.app/Contents/MacOS/yaar` — or null for a bare binary and for a source checkout.
 */
export const MACOS_APP_BUNDLE: string | null = (() => {
  if (!IS_BUNDLED_EXE || process.platform !== 'darwin') return null;
  const macosDir = dirname(process.execPath);
  const contents = dirname(macosDir);
  const bundle = dirname(contents);
  return basename(macosDir) === 'MacOS' && basename(contents) === 'Contents' && bundle.endsWith('.app')
    ? bundle
    : null;
})();

/**
 * Project root directory.
 * - Bundled exe: directory containing the executable
 * - Bundled exe inside a macOS `.app`: `~/Library/Application Support/YAAR`. Everything
 *   hangs off this root — config, storage, session logs, apps, `.env` — and the bundle is
 *   no place for any of it: writing inside a signed bundle breaks its signature, which is
 *   what macOS ties a granted permission (the microphone) to. The bundle carries its
 *   apps in `Contents/Resources/apps`; `macos-bundle.ts` copies them here.
 * - Development: 4 levels up from src/config/ (packages/server/src/config → project root)
 */
export const PROJECT_ROOT = MACOS_APP_BUNDLE
  ? join(homedir(), 'Library', 'Application Support', 'YAAR')
  : IS_BUNDLED_EXE
    ? dirname(process.execPath)
    : join(__dirname, '..', '..', '..', '..');

/** Directory of this module — the base for dev-time package resolution. */
export const CONFIG_MODULE_DIR = __dirname;

// __YAAR_VERSION is injected at compile time via bun build --define, alongside
// __YAAR_BUNDLED. It has to be: a bundled exe has no package.json beside it to
// read, since PROJECT_ROOT there is whatever directory the user dropped the
// binary in.
declare const __YAAR_VERSION: string | undefined;

function resolveVersion(): string {
  if (typeof __YAAR_VERSION !== 'undefined' && __YAAR_VERSION) return __YAAR_VERSION;
  try {
    const pkg = JSON.parse(readFileSync(join(PROJECT_ROOT, 'package.json'), 'utf-8'));
    if (typeof pkg.version === 'string') return pkg.version;
  } catch {
    /* not a checkout either — fall through to the sentinel */
  }
  return '0.0.0-unknown';
}

/**
 * The running YAAR version — one source per build shape.
 *
 * The exe gets the compile-time define; `bun run` reads PROJECT_ROOT/package.json,
 * where the repo is right there and a constant baked at some earlier build would
 * be free to go stale. `scripts/release/set-version.ts` stamps that package.json and
 * `scripts/build/exe-bundle.js` reads the same file for the define, so the two
 * paths agree by construction.
 *
 * `0.0.0-unknown` means neither source answered — a build that lost the define,
 * not a version. It is deliberately not a plausible-looking number.
 */
export const YAAR_VERSION: string = resolveVersion();

/**
 * Load `PROJECT_ROOT/.env` into `process.env`.
 *
 * Bun auto-loads `.env` from the *current working directory*, and the server is never
 * started from the repo root: `scripts/dev/start.sh` runs `bun run --filter @yaar/server dev`,
 * whose cwd is `packages/server/`. So the root `.env` — the one file the README and
 * CLAUDE.md tell you to put credentials in — was silently never read, and every var in
 * it read back as undefined. Anchoring to PROJECT_ROOT instead of cwd fixes that for
 * every consumer at once, and gets the bundled exe a `.env` next to the executable for
 * free (PROJECT_ROOT is the exe's own directory there).
 *
 * The real environment always wins: `PORT=9000 make claude-dev` and a test's YAAR_CONFIG
 * must not lose to a stale file on disk. That also keeps this a no-op in CI.
 *
 * `YAAR_SKIP_DOTENV=1` skips the file entirely. That is `scripts/test/env.ts` — a test run
 * pins every knob explicitly, and "fill in what is unset" is exactly the door a developer's
 * `.env` would otherwise walk back through after the scrub.
 *
 * Deliberately a small parser rather than a dependency: `KEY=VALUE`, `#` comments,
 * optional `export ` prefix, optional surrounding quotes. Values are taken literally
 * to the end of the line — no inline-comment stripping, since a `#` inside an
 * unquoted secret is far likelier than a trailing comment on a credential.
 */
function loadRootEnv(): void {
  if (process.env.YAAR_SKIP_DOTENV === '1') return;
  const envPath = join(PROJECT_ROOT, '.env');
  if (!existsSync(envPath)) return;

  let contents: string;
  try {
    contents = readFileSync(envPath, 'utf-8');
  } catch {
    return; // Unreadable .env is not worth crashing the server over.
  }

  for (const rawLine of contents.split('\n')) {
    const line = rawLine.trim();
    if (line === '' || line.startsWith('#')) continue;

    const eq = line.indexOf('=');
    if (eq === -1) continue;

    const key = line
      .slice(0, eq)
      .replace(/^export\s+/, '')
      .trim();
    if (key === '' || process.env[key] !== undefined) continue;

    let value = line.slice(eq + 1).trim();
    const quote = value[0];
    if ((quote === '"' || quote === "'") && value.endsWith(quote) && value.length > 1) {
      value = value.slice(1, -1);
    }
    process.env[key] = value;
  }
}

loadRootEnv();

/**
 * Workspace-name rule: one path segment — a letter or digit, then letters, digits,
 * dots, hyphens or underscores. The leading-alnum requirement is also what keeps
 * `.`/`..` and hidden-dir names out, so the name is safe to join under `workspaces/`.
 */
export function workspaceNameRefusal(name: string): string | null {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) {
    return `Invalid workspace name "${name}". Use letters, digits, dots, hyphens or underscores, starting with a letter or digit.`;
  }
  return null;
}

/** The path overrides a workspace stands for, derived from its directory. Pure — exported for tests. */
export function workspaceEnvDefaults(name: string, projectRoot: string): Record<string, string> {
  const base = join(projectRoot, 'workspaces', name);
  return {
    YAAR_STORAGE: join(base, 'storage'),
    YAAR_CONFIG: join(base, 'config'),
    YAAR_SESSION_LOGS: join(base, 'session_logs'),
    YAAR_USER_APPS: join(base, 'user-apps'),
  };
}

/**
 * Apply `YAAR_WORKSPACE` onto the four state-root overrides.
 *
 * A workspace *is* this bundle and nothing more: `YAAR_WORKSPACE=game-dev` is shorthand
 * for pointing storage, config, session logs and user-apps at `workspaces/game-dev/`,
 * so a whole experiment lives in one disposable directory and the default roots stay
 * untouched. An individually set var still wins — fill-in-if-unset, same contract as
 * `loadRootEnv()` — which is also what keeps the test env's explicit temp-dir pins
 * authoritative.
 *
 * Must run before `loadPersistedRemote()`, so the persisted `remote` preference is read
 * from the workspace's own settings.json. An invalid name throws rather than falling
 * back to the default roots: silently writing an experiment's state into the very
 * directories the workspace existed to protect is the one failure mode this feature
 * cannot have.
 */
function applyWorkspace(): string | null {
  const name = process.env.YAAR_WORKSPACE?.trim();
  if (!name) return null;
  const refusal = workspaceNameRefusal(name);
  if (refusal) throw new Error(`YAAR_WORKSPACE: ${refusal}`);
  for (const [key, value] of Object.entries(workspaceEnvDefaults(name, PROJECT_ROOT))) {
    if (process.env[key] === undefined) process.env[key] = value;
  }
  return name;
}

/** Active workspace name, or null when running on the default roots. */
export const WORKSPACE_NAME = applyWorkspace();

/**
 * Apply the persisted `remote` preference (`config/settings.json`) onto
 * `process.env.REMOTE`, unless an explicit `REMOTE` env var already set it.
 *
 * This is what makes remote mode togglable from the configurations app: the app writes
 * `remote` into settings.json, and the choice takes effect on the next start. A real
 * `REMOTE=1` (`make claude`, CI) always wins — we only fill in when the var is unset.
 *
 * Read synchronously here because `IS_REMOTE`, and everything derived from it (the bind
 * address in `main.ts`, the auth gate in `auth.ts`, app-origin isolation), are module-load
 * constants — the preference has to be resolved before they are evaluated, i.e. before any
 * async settings read could run. A malformed file falls back to the default (local).
 */
function loadPersistedRemote(): void {
  if (process.env.REMOTE !== undefined) return;
  const configDir = process.env.YAAR_CONFIG || join(PROJECT_ROOT, 'config');
  const settingsPath = join(configDir, 'settings.json');
  if (!existsSync(settingsPath)) return;
  try {
    const parsed = JSON.parse(readFileSync(settingsPath, 'utf-8'));
    if (parsed && parsed.remote === true) process.env.REMOTE = '1';
  } catch {
    // Unreadable/malformed settings.json must not crash boot.
  }
}

loadPersistedRemote();

const DEFAULT_PORT = getEnvInt('PORT', 8000);

/** Current server port (may differ from default if the default was in use). */
export function getPort(): number {
  return getEnvInt('PORT', DEFAULT_PORT);
}

export function setPort(p: number): void {
  process.env.PORT = String(p);
}

/**
 * Remote mode — token auth, `0.0.0.0` bind, QR access.
 *
 * Driven purely by `REMOTE` (env var or the persisted `remote` setting applied above).
 * **The bundled exe no longer forces this on:** it defaults to local, so a shipped exe
 * runs single-user on loopback (no token) with app-origin isolation active, and the user
 * opts into remote from the configurations app when they want network/phone access.
 */
export const IS_REMOTE = process.env.REMOTE === '1';

/**
 * DPI bypass — route TLS through a local fragmenting CONNECT proxy (`@yaar/lib/freedpi`).
 *
 * **Default on.** `YAAR_FREEDPI=0` forces it off.
 *
 * It was opt-in while it was a feature you had to know you needed, which meant the
 * people it was written for — the ones whose network resets a ClientHello by its SNI —
 * only got it if they already knew why YAAR could not load a page. That is the wrong
 * way round: a blocked host is invisible until you have the bypass to compare against.
 *
 * Defaulting on is affordable because the bypass costs nothing until it is used. Every
 * host starts on the direct path and only an injected-looking reset moves it off
 * (`@yaar/lib/freedpi`'s policy), so an unblocked network pays one extra loopback hop and
 * keeps its latency. What the flag being on does change unconditionally is name
 * resolution — DoH rather than the system resolver — which is why `resolve.ts` falls
 * back to the system resolver instead of failing the connection when DoH cannot answer.
 *
 * Turn it off with `YAAR_FREEDPI=0` if you need the system resolver's answers (split
 * DNS, a private zone reached by public-looking name) or Chrome's HTTP/3, which
 * `--disable-quic` has to give up for the proxy to see the traffic at all.
 */
export const IS_FREEDPI = process.env.YAAR_FREEDPI !== '0';


/**
 * Fable mode — `FABLE=1` runs the monitor agent on Fable and pins every other agent
 * (session, app, sub-agent) to Opus. The tier mapping lives in
 * `agents/profiles/model-tiers.ts`.
 *
 * A function, not a module-load constant, so a test can flip it without re-importing.
 */
export function isFableMode(): boolean {
  return process.env.FABLE === '1';
}

/**
 * Self cache management — gives Claude monitor and app agents a `remove_cache` tool that
 * drops earlier tool results and messages from their own context
 * (`providers/claude/self-cache.ts`). On by default; `ENABLE_SELF_CACHE_MANAGEMENT=0` is
 * the way out if an SDK bump changes the CLI transcript it rewrites, a format the SDK does
 * not publish.
 *
 * A function for the same reason as {@link isFableMode}.
 */
export function isSelfCacheManagementEnabled(): boolean {
  return process.env.ENABLE_SELF_CACHE_MANAGEMENT !== '0';
}

/**
 * App-origin isolation — the origin boundary that makes an app's principal
 * unforgeable (Stages 1 + 2).
 *
 * When on, `source:'user'` app iframes are served from the `127.0.0.1` alias while
 * the desktop stays on `localhost` — the same socket, a distinct browser origin —
 * and `resolvePrincipal` refuses a token-less request that carries the app origin,
 * so an app can no longer omit its token and be read as the host.
 *
 * **Default on.** `YAAR_APP_ORIGIN_ISOLATION=0` forces it off; that switch is what
 * {@link isAppOriginIsolationRequested} reports, and it governs *both* ways of getting
 * a boundary.
 *
 * This predicate is only the **loopback-alias** way — the `localhost`/`127.0.0.1`
 * split, which has no meaning over a network and so is local-mode only. Remote mode
 * gets a boundary from the transport instead (two Tailscale Serve ports pointed at two
 * local sockets), installed at runtime by the lifecycle. Ask
 * `http/origin-boundary.ts` which boundary is actually in force; this function does not
 * know about the remote one.
 */
export function isAppOriginIsolationEnabled(): boolean {
  return isAppOriginIsolationRequested() && !IS_REMOTE;
}

/** Has the user left app-origin isolation switched on? (Independent of transport.) */
export function isAppOriginIsolationRequested(): boolean {
  return process.env.YAAR_APP_ORIGIN_ISOLATION !== '0';
}

export const APP_ORIGIN_ISOLATION = isAppOriginIsolationEnabled();

/**
 * Serve each installed app from its own `<appId>.localhost` origin instead of the shared
 * `127.0.0.1` alias? **Default on**; `=0` keeps every installed app on the shared alias
 * (`docs/proposals/app_site_isolation_proposal.md`).
 *
 * Only meaningful where the loopback boundary is: it refines `loopback-alias`, it does not
 * replace isolation. A function, like the two above, so a test can flip it.
 */
export function isPerAppOriginRequested(): boolean {
  return process.env.YAAR_PER_APP_ORIGIN !== '0';
}

/**
 * The loopback hostnames the origin boundary pins to (Stage 2).
 *
 * The desktop lives on `localhost`; installed (`source:'user'`) apps are served
 * from `127.0.0.1` — the same socket, a distinct browser origin. The server keeps
 * the desktop off the app alias (redirects a document that lands on `127.0.0.1`
 * back to localhost), so a token-less request that *does* carry the app origin is
 * an app, never the host. Both sides — this constant and the frontend's
 * `siblingLoopbackOrigin()` — must agree on the assignment.
 */
export const DESKTOP_ORIGIN_HOST = 'localhost';
export const APP_ORIGIN_HOST = '127.0.0.1';

/** Dev mode: local development with live reload (not remote, not bundled). */
export const IS_DEV = !IS_REMOTE && !IS_BUNDLED_EXE;

/**
 * Sweep session logs that recorded nothing at launch? **Default on.**
 *
 * Every boot mints a `session_logs/` directory eagerly (so a click before the first
 * message is still logged), so every launch the user closed without typing leaves an
 * empty one behind — in `yaar://history/` and `GET /api/sessions` as much as on disk.
 * `YAAR_KEEP_EMPTY_SESSIONS=1` keeps them, for anyone who wants a directory per launch
 * as a record that the launch happened. What counts as empty, and what protects a
 * concurrently-running instance's log, is `logging/prune.ts`.
 */
export function shouldPruneEmptySessions(): boolean {
  return process.env.YAAR_KEEP_EMPTY_SESSIONS !== '1';
}

export const MARKET_URL = process.env.MARKET_URL ?? 'https://yaarmarket.vercel.app';

/**
 * Google OAuth client — the publisher identity YAAR presents to the marketplace.
 *
 * Must be a **Desktop app** client. Only that client type accepts a loopback
 * redirect on an arbitrary port, and the port here is not fixed: `setPort()`
 * moves it whenever 8000 is taken. A Web client would have to pre-register every
 * possible `http://127.0.0.1:<port>/...` and would reject the rest.
 *
 * Baked in rather than asked for. This is YAAR's identity, not the user's — every
 * install presents the same client, and *who is signing in* is proven by the ID
 * token Google signs, which the marketplace verifies against Google's public keys
 * (`aud == GOOGLE_CLIENT_ID`, `email_verified`). A client id is public by
 * construction: it rides in every authorization URL, visible in the address bar.
 * Requiring each user to register their own Cloud project bought nothing and put
 * console busywork in front of publishing.
 *
 * **There is deliberately no client secret here.** Google's token endpoint demands
 * one for Desktop clients, but an open-source app installed on user machines has
 * nowhere to keep it — and a live `GOCSPX-` value in a public repo is reported to
 * Google as a leak by GitHub's scanner. So YAAR never holds one: it runs the
 * authorization step, then hands the code to the marketplace, which adds the secret
 * and calls Google (`features/market/google-auth.ts`). PKCE, not the secret, is what
 * binds a code to this process.
 *
 * Overridable by env for self-hosters running their own marketplace. If you change
 * it, change `GOOGLE_CLIENT_ID` on the marketplace deploy too — it is the `aud`
 * every ID token is checked against, and the two must match.
 */
export const GOOGLE_CLIENT_ID =
  process.env.GOOGLE_CLIENT_ID ??
  '901803685747-rlve6phohc7lerkm1ivjufff8dm2anai.apps.googleusercontent.com';
