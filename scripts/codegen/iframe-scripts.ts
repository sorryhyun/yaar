/**
 * Bundles the scripts injected into app iframes into the string constants that ship.
 *
 *   bun scripts/codegen/iframe-scripts.ts        (make iframe-scripts)
 *
 * The sources are ordinary modules in packages/shared/src/iframe-scripts/, each exporting
 * `install()`. The output, packages/shared/src/injected-scripts.generated.ts, is checked in:
 * the bundled exe has no sources to bundle from at runtime, and shared's own build is `tsc`.
 *
 * The output records what went into it and a hash of that, and a shared test recomputes
 * the hash (`injected-scripts-sync.test.ts`). The hash is of the inputs because the
 * bundler's output may differ between Bun versions with nothing wrong.
 */
import { join, relative } from 'node:path';
import { APP_MSG } from '../../packages/shared/src/app-protocol.ts';
import { PALETTE_DARK } from '../../packages/shared/src/design/tokens.ts';

const SHARED = join(import.meta.dir, '../../packages/shared');
const TARGET = join(SHARED, 'src/injected-scripts.generated.ts');

/** Constant name → module in packages/shared/src/iframe-scripts/. */
const SCRIPTS = {
  IFRAME_IME_GUARD_SCRIPT: 'ime-guard',
  IFRAME_AUTOFILL_GUARD_SCRIPT: 'autofill-guard',
  IFRAME_CAPTURE_HELPER_SCRIPT: 'capture',
  IFRAME_VERB_SDK_SCRIPT: 'verb-sdk',
  IFRAME_STORAGE_SDK_SCRIPT: 'storage-sdk',
  IFRAME_FETCH_PROXY_SCRIPT: 'fetch-proxy',
  IFRAME_APP_PROTOCOL_SCRIPT: 'app-protocol',
  IFRAME_CONTEXTMENU_SCRIPT: 'contextmenu',
  IFRAME_NOTIFICATIONS_SDK_SCRIPT: 'notifications-sdk',
  IFRAME_DEVICE_SDK_SCRIPT: 'device-sdk',
  IFRAME_TEXT_SELECTION_SCRIPT: 'text-selection',
  IFRAME_WINDOWS_SDK_SCRIPT: 'windows-sdk',
  IFRAME_CONSOLE_CAPTURE_SCRIPT: 'console-capture',
};

/**
 * Constant tables whose members are written into the source as literals before bundling.
 * Every script is its own bundle, so an ordinary import would put the whole table in each
 * of them: a dozen copies of every message name, in every compiled app.
 */
const TABLES: Record<string, Record<string, unknown>> = { APP_MSG, PALETTE_DARK };

function tableValue(name: string): string {
  const [table, key] = name.split('.');
  const value = TABLES[table][key];
  if (typeof value !== 'string') throw new Error(`${name} is not a string constant`);
  return value;
}

export interface ScriptInputs {
  /** Every module a bundle includes, relative to packages/shared. */
  files: readonly string[];
  /** Every table member written in as a literal, e.g. `APP_MSG.ready`. */
  constants: readonly string[];
}

export async function hashInputs({ files, constants }: ScriptInputs): Promise<string> {
  const hasher = new Bun.CryptoHasher('sha256');
  for (const file of files) {
    const text = await Bun.file(join(SHARED, file)).text();
    // A Windows checkout may hold the same source with CRLF endings.
    hasher.update(`${file}\0${text.replaceAll('\r\n', '\n')}\0`);
  }
  for (const name of constants) hasher.update(`${name}\0${tableValue(name)}\0`);
  return hasher.digest('hex');
}

async function bundle(name: string, files: Set<string>, constants: Set<string>): Promise<string> {
  const entry = join(SHARED, `src/iframe-scripts/${name}.entry.ts`);
  const result = await Bun.build({
    entrypoints: [entry],
    files: { [entry]: `import { install } from './${name}.js';\ninstall();\n` },
    target: 'browser',
    format: 'iife',
    root: SHARED,
    plugins: [
      {
        name: 'iframe-script-sources',
        setup(build) {
          build.onLoad({ filter: /packages[\\/]shared[\\/]src[\\/].*\.ts$/ }, async ({ path }) => {
            if (path === entry) return undefined;
            files.add(relative(SHARED, path).replaceAll('\\', '/'));
            const source = await Bun.file(path).text();
            const contents = source.replace(/\b(?:APP_MSG|PALETTE_DARK)\.\w+\b/g, (name) => {
              constants.add(name);
              return JSON.stringify(tableValue(name));
            });
            return { contents, loader: 'ts' };
          });
        },
      },
    ],
  });
  const code = (await result.outputs[0].text()).trim();
  // The compiler writes these into an inline <script>.
  if (/<\/script|<!--/i.test(code)) throw new Error(`${name}: output would break out of <script>`);
  // ASCII only, so a page that declares no charset runs the same script. What is left after
  // bundling is string and regex literals, where the escape means the character.
  return code.replace(
    /[^\x00-\x7f]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
}

async function generate(): Promise<string> {
  const fileSet = new Set<string>();
  const constantSet = new Set<string>();
  const scripts: string[] = [];
  for (const [constant, name] of Object.entries(SCRIPTS)) {
    const code = await bundle(name, fileSet, constantSet);
    const literal = code.replace(/[\\`]|\$\{/g, '\\$&');
    scripts.push(`export const ${constant} = \`\n${literal}\n\`;\n`);
  }
  const files = [...fileSet].sort();
  const constants = [...constantSet].sort();
  return [
    '// Generated by scripts/codegen/iframe-scripts.ts from src/iframe-scripts/. Do not edit:',
    '// run `make iframe-scripts`.',
    '',
    '/** What the scripts below were built from. Read by injected-scripts-sync.test.ts only. */',
    'export const INJECTED_SCRIPT_INPUTS = {',
    `  sha256: '${await hashInputs({ files, constants })}',`,
    '  files: [',
    ...files.map((f) => `    '${f}',`),
    '  ],',
    '  constants: [',
    ...constants.map((c) => `    '${c}',`),
    '  ],',
    '};',
    '',
    ...scripts,
  ].join('\n');
}

if (import.meta.main) {
  // The bundler labels each module with its path from the working directory, and the compiler
  // hashes these bytes to decide which apps are stale: the same sources have to give the same
  // output wherever this is run from.
  process.chdir(SHARED);
  await Bun.write(TARGET, await generate());
  console.log(`wrote ${TARGET}`);
}
