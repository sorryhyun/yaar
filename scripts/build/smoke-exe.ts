/**
 * Boot a built standalone exe the way a user has it (binary + sibling apps/) and prove it
 * works. Exits 1, with the boot log, on the first thing that does not.
 *
 *   bun scripts/build/smoke-exe.ts --binary dist/yaar [--apps apps]
 *
 * Used by build-exe.yml on every platform and by release.yml on the apps archive about to ship,
 * which is why it is a script and not shell in a workflow: it has to run on Windows too.
 *
 * Every app's `dist/` is left out of the copy, so the exe compiles them all at boot. That is
 * the part a serving /health says nothing about: resolving `@bundled/*` from the embedded
 * libraries, and running an app in a Worker loaded from disk to read its protocol. Both have
 * broken in the exe while working in a repo checkout.
 *
 * No agent turn: a CI runner has no Claude or Codex CLI. Warm-pool init failing there is
 * logged, not fatal, so it does not count against the boot.
 */

import {
  chmodSync,
  cpSync,
  existsSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
} from 'fs';
import { tmpdir } from 'os';
import { basename, join, resolve } from 'path';

const BOOT_TIMEOUT_MS = 60_000;
const COMPILE_TIMEOUT_MS = 180_000;

const args = process.argv.slice(2);
function getArg(name: string): string | undefined {
  const idx = args.indexOf(`--${name}`);
  return idx === -1 ? undefined : args[idx + 1];
}

const binary = getArg('binary');
if (!binary) {
  console.error('Usage: bun scripts/build/smoke-exe.ts --binary <path> [--apps <dir>]');
  process.exit(1);
}
const appsSource = resolve(getArg('apps') ?? 'apps');

const work = mkdtempSync(join(tmpdir(), 'yaar-smoke-'));
const exe = join(work, process.platform === 'win32' ? 'yaar.exe' : 'yaar');
const appsDir = join(work, 'apps');
const logPath = join(work, 'boot.log');

cpSync(resolve(binary), exe);
chmodSync(exe, 0o755);
cpSync(appsSource, appsDir, {
  recursive: true,
  filter: (src) => !['dist', 'node_modules'].includes(basename(src)),
});
const appIds = readdirSync(appsDir).filter((id) => existsSync(join(appsDir, id, 'src', 'main.ts')));

// An OS-assigned port, so a YAAR already running on this machine is not what answers.
const probe = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response() });
const port = probe.port;
await probe.stop(true);
const base = `http://127.0.0.1:${port}`;

const env: Record<string, string | undefined> = {
  ...process.env,
  PORT: String(port),
  MCP_SKIP_AUTH: '1',
  YAAR_CONFIG: join(work, 'config'),
  YAAR_STORAGE: join(work, 'storage'),
  YAAR_WEBVIEW: '0',
};
// The exe opens a browser once it serves, and shuts down when that browser closes. With no
// display Chrome exits at once, which the exe reads as "delegated" and keeps running.
delete env.DISPLAY;
delete env.WAYLAND_DISPLAY;

// One append-mode descriptor for both streams: opened separately, each would write from its own
// offset and overwrite the other's lines, including the ones searched for below.
const logFile = openSync(logPath, 'a');
const proc = Bun.spawn([exe], {
  cwd: work,
  env,
  stdin: 'ignore',
  stdout: logFile,
  stderr: logFile,
});

const readLog = () => (existsSync(logPath) ? readFileSync(logPath, 'utf-8') : '');

/** Poll `done` until it holds; throw if the exe dies or the time runs out first. */
async function waitFor(what: string, timeoutMs: number, done: () => Promise<boolean> | boolean) {
  const deadline = Date.now() + timeoutMs;
  while (!(await done())) {
    if (proc.exitCode !== null || proc.signalCode !== null) {
      throw new Error(`yaar exited (${proc.exitCode ?? proc.signalCode}) before ${what}`);
    }
    if (Date.now() > deadline) throw new Error(`timed out after ${timeoutMs / 1000}s: ${what}`);
    await Bun.sleep(250);
  }
}

async function get(path: string): Promise<Response> {
  const res = await fetch(base + path, { signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`GET ${path} returned ${res.status}`);
  return res;
}

async function smoke(): Promise<void> {
  if (appIds.length === 0) throw new Error(`no app with src/main.ts under ${appsSource}`);

  await waitFor('/health responded', BOOT_TIMEOUT_MS, () =>
    get('/health').then(
      () => true,
      () => false,
    ),
  );
  const health = (await (await get('/health')).json()) as { status?: string };
  if (health.status !== 'ok') throw new Error(`unexpected /health: ${JSON.stringify(health)}`);

  if (!(await (await get('/')).text()).includes('<div id="root"')) {
    throw new Error('/ did not serve the frontend shell');
  }

  const { apps } = (await (await get('/api/apps')).json()) as { apps?: unknown[] };
  if (!apps?.length) throw new Error('/api/apps listed no apps');

  const missing = () => appIds.filter((id) => !existsSync(join(appsDir, id, 'dist', 'index.html')));
  await waitFor('every app compiled', COMPILE_TIMEOUT_MS, () => {
    if (readLog().includes('failed to compile app')) {
      throw new Error(`the exe could not compile: ${missing().join(', ')}`);
    }
    return missing().length === 0;
  });

  console.log(
    `Smoke test passed: /health ok, frontend served, ${apps.length} apps listed, ` +
      `${appIds.length} compiled from source.`,
  );
}

let failure: unknown;
try {
  await smoke();
} catch (err) {
  failure = err;
}

proc.kill();
await Promise.race([proc.exited, Bun.sleep(10_000)]);

if (failure) {
  const message = failure instanceof Error ? failure.message : String(failure);
  console.error(`--- boot log ---\n${readLog()}\n----------------`);
  console.error(`${process.env.GITHUB_ACTIONS ? '::error::' : ''}Smoke test failed: ${message}`);
}
try {
  rmSync(work, { recursive: true, force: true });
} catch {
  // Windows keeps the exe locked for a moment after it exits; the temp dir can stay.
}
process.exit(failure ? 1 : 0);
