export {};
import { suite, eq, ok, throwsWith, type Suite } from './harness';
import {
  isInstalledDevtools,
  projectPath,
  previewWindowIdFor,
  relativizeProjectPaths,
  isImagePath,
  isBinaryPath,
  mediaKind,
  isGeneratedPath,
  normalizeProjectPath,
  nearbyPaths,
  globToRegExp,
  assetImportLine,
  appIdFromName,
  scaffoldMain,
  parseDiagnostics,
  applyEdits,
  editText,
  countOccurrences,
  truncateRemoved,
  formatRemoved,
  diffStats,
  changedLineRanges,
  formatLineRanges,
  buildPatch,
  truncatePatch,
  resolveCompileStatus,
  bumpPatch,
  withAppJsonVersion,
  planDeployVersion,
  installedVersionOf,
  manifestString,
  identifierAt,
  isReferenceLookupPath,
  otherReferences,
  otherReferencesSummary,
  applyHunksWithin,
  scanJs,
  classifyChange,
  findStaleFileRefs,
  cssSelectorClasses,
  markupClasses,
  cssClassReport,
  filesNamedInTask,
  splitBySize,
  clipMatchLine,
  pickFields,
  pickPaths,
  MISSING,
  fileTotals,
  summarizeSamples,
  collapseAuditText,
  analyzeAudio,
  compareReports,
  kWeightingFilters,
  testWindowIdFor,
  parseTestReport,
  trimTestError,
  markdownOutline,
  markdownSection,
  summarizeFiles,
  groupByFile,
  countLines,
  sliceLines,
  searchSources,
  verbUsesIn,
  collectVerbUses,
  storagePollsIn,
  planAssetImport,
  appSourceRef,
  base64ByteLength,
  formatGrepHits,
  attributeCallers,
  innerWaitMs,
  decodeStateText,
  largestFirst,
  isShippedPath,
  diffTrees,
  treePatch,
  findRealStoragePaths,
  storageDirsToWatch,
  diffStorageListings,
  protocolSizeReport,
  checkDocMentions,
  type ProtocolDoc,
} from '../lib';

// Checks over src/lib — the pure layer, which is exactly the part that can be
// exercised without booting the IDE. Each check pins a documented behaviour, not an
// implementation detail: what is asserted below is what the surrounding comments in
// src/lib promise, so a check failing means a promise was broken.

const paths = suite('paths', {
  'projectPath with and without a sub-path'() {
    eq(projectPath('123'), 'projects/123');
    eq(projectPath('123', 'src/main.ts'), 'projects/123/src/main.ts');
  },

  // The preview sweep deletes on this answer, so anything unrecognised is a preview.
  'only the installed document counts as installed Dev Tools'() {
    ok(isInstalledDevtools('/api/apps/devtools/index.html'), 'the installed app');
    ok(
      !isInstalledDevtools('/api/storage/apps/devtools/projects/123/dist/index.html'),
      "a project's build",
    );
    ok(!isInstalledDevtools('/api/apps/devtools-clone/index.html'), 'another app');
    ok(!isInstalledDevtools('/'), 'an unknown document');
  },

  // Namespaced by project so two clones of the same app cannot collide on a window id.
  'preview window ids are namespaced by project'() {
    eq(previewWindowIdFor('123'), 'devtools-preview-123');
    ok(previewWindowIdFor('a') !== previewWindowIdFor('b'), 'distinct projects, distinct ids');
  },

  'host-absolute sandbox paths are rewritten to project-relative'() {
    eq(
      relativizeProjectPaths(
        ['/Users/me/yaar/storage/apps/devtools/projects/999/src/main.ts:6:25: oops'],
        '999',
      ),
      ['src/main.ts:6:25: oops'],
    );
  },

  'every occurrence in a message is rewritten, not just the first'() {
    eq(relativizeProjectPaths(['/a/projects/7/src/x.ts and /a/projects/7/src/y.ts'], '7'), [
      'src/x.ts and src/y.ts',
    ]);
  },

  // The id is interpolated into a RegExp, so anything that is not id-shaped is left alone
  // rather than compiled.
  'a project id that is not id-shaped is refused, not interpolated'() {
    const input = ['/a/projects/.*/src/x.ts'];
    eq(relativizeProjectPaths(input, '.*'), input);
  },

  'image paths are raster only — svg is text'() {
    eq(isImagePath('a/b.png'), true);
    eq(isImagePath('A/B.JPEG'), true);
    eq(isImagePath('a/b.svg'), false);
    eq(isImagePath('a/b.ts'), false);
  },

  'binary paths exclude the JSON-ish assets worth reading'() {
    eq(isBinaryPath('a/b.woff2'), true);
    eq(isBinaryPath('a/b.glb'), true);
    eq(isBinaryPath('a/b.gltf'), false);
    eq(isBinaryPath('a/b.svg'), false);
    for (const ext of ['flac', 'ogg', 'opus', 'm4a', 'aac', 'webm', 'dat'])
      eq(isBinaryPath(`a/b.${ext}`), true, `.${ext} is audio/data, not text`);
  },

  'media files open in a player, other binaries and text in none'() {
    eq(mediaKind('a/b.png'), 'image');
    eq(mediaKind('a/b.WAV'), 'audio');
    eq(mediaKind('a/b.m4a'), 'audio');
    eq(mediaKind('a/b.webm'), 'video');
    eq(mediaKind('a/b.svg'), null);
    eq(mediaKind('a/b.woff2'), null);
    // Every playable file is binary too, so none of them ever reaches the textarea.
    for (const ext of ['png', 'mp3', 'wav', 'flac', 'ogg', 'opus', 'm4a', 'aac', 'webm', 'mp4'])
      eq(isBinaryPath(`a/b.${ext}`), true, `.${ext}`);
  },

  'generated output is recognised wherever it sits in the tree'() {
    eq(isGeneratedPath('dist/index.html'), true);
    eq(isGeneratedPath('node_modules/x/index.js'), true);
    eq(isGeneratedPath('.git/config'), true);
    eq(isGeneratedPath('packages/app/build/out.js'), true, 'nested build output');
    eq(isGeneratedPath('src/vendor/lib.min.js'), true);
    eq(isGeneratedPath('src/main.js.map'), true);
  },

  // The whole point of the filter is that source survives it.
  'source is not mistaken for generated output'() {
    eq(isGeneratedPath('src/main.ts'), false);
    eq(isGeneratedPath('src/protocol/build.ts'), false, 'a file named build is source');
    eq(isGeneratedPath('src/services/dist.ts'), false);
    eq(isGeneratedPath('AGENTS.md'), false);
  },

  'assetImportLine writes a specifier relative to src/main.ts'() {
    eq(assetImportLine('src/assets/my-icon.png'), "import myIcon from './assets/my-icon.png';");
    eq(assetImportLine('src/assets/panel.html'), "import panel from './assets/panel.html';");
    eq(assetImportLine('src/assets/kick.flac'), "import kick from './assets/kick.flac';");
  },

  'assetImportLine declines what the bundler would not inline'() {
    eq(assetImportLine('src/main.ts'), null, 'code is not an asset');
    eq(assetImportLine('assets/x.png'), null, 'outside src/ has no stable specifier');
  },

  // The variable name is derived, and a derived name still has to be a legal identifier.
  'a derived variable name never starts with a digit'() {
    eq(assetImportLine('src/assets/3d-model.glb'), "import dModel from './assets/3d-model.glb';");
    eq(assetImportLine('src/assets/2048.png'), "import asset from './assets/2048.png';");
  },
});

const projectPaths = suite('project-paths', {
  'inner dots resolve; a path is left as the file it plainly names'() {
    eq(normalizeProjectPath('src/main.ts'), 'src/main.ts');
    eq(normalizeProjectPath('/src//./ui/../main.ts'), 'src/main.ts');
    eq(normalizeProjectPath('src/../app.json'), 'app.json');
  },

  // Refusal must be distinguishable from absence, so escaping is null, never a path.
  'climbing past the root is null, however it is spelled'() {
    eq(normalizeProjectPath('../../../../config/settings.json'), null);
    eq(normalizeProjectPath('src/../../x'), null);
    eq(normalizeProjectPath('..'), null);
  },

  'nearby paths rank a same-named file above mere siblings'() {
    const existing = ['src/main.ts', 'src/ui/editor.ts', 'src/services/files.ts', 'app.json'];
    eq(nearbyPaths('src/files.ts', existing)[0], 'src/services/files.ts');
    eq(nearbyPaths('src/Main.ts', existing)[0], 'src/main.ts', 'case-only difference first');
    ok(nearbyPaths('src/nope.ts', existing).includes('src/main.ts'), 'siblings still offered');
    eq(nearbyPaths('zzz/q.md', existing), [], 'nothing plausible is nothing');
  },

  'glob stars stop at slashes; double stars cross them, root included'() {
    const m = (glob: string, path: string) => globToRegExp(glob).test(path);
    eq(m('*.ts', 'main.ts'), true);
    eq(m('*.ts', 'src/main.ts'), false, '* is one level');
    eq(m('**/*.ts', 'main.ts'), true, '**/ matches zero directories');
    eq(m('**/*.ts', 'src/ui/editor.ts'), true);
    eq(m('src/**', 'src/ui/editor.ts'), true);
    eq(m('src/*.{ts,css}', 'src/styles.css'), true);
    eq(m('src/*.{ts,css}', 'src/app.json'), false);
    eq(m('a.b', 'aXb'), false, 'regex metacharacters are literal');
    throwsWith(() => globToRegExp('src/{a,b'), 'unclosed');
  },
});

const scaffold = suite('scaffold', {
  'a name slugifies to a deployable id'() {
    eq(appIdFromName('My App', '1'), 'my-app');
    eq(appIdFromName('  Hello--World!! ', '1'), 'hello-world');
  },

  // Both cases are legal project names and illegal app ids; neither may be rejected.
  'a leading digit and an all-non-ASCII name still produce an id'() {
    eq(appIdFromName('2048', '1'), 'app-2048');
    eq(appIdFromName('한글', '77'), 'app-77');
  },

  // deploy's own rule. An id that fails it would be refused much later and elsewhere.
  'every derived id satisfies deploy’s /^[a-z][a-z0-9-]*$/'() {
    const legal = /^[a-z][a-z0-9-]*$/;
    for (const name of ['My App', '2048', '한글', '  Hello--World!! ', '___', 'a']) {
      const id = appIdFromName(name, '42');
      ok(legal.test(id), `${JSON.stringify(name)} produced an illegal id: ${id}`);
    }
  },

  'the scaffold follows the App Authoring Contract'() {
    const src = scaffoldMain('Demo', 'demo');
    ok(src.includes('export default defineApp({'), 'one default defineApp export');
    ok(src.includes("id: 'demo',"), 'the id the compiler compares against app.json');
    ok(!src.includes('document.getElementById'), 'never looks up its own mount point');
  },

  // Without a locale Zod Mini reports a wrong type as a bare "Invalid input".
  'the scaffold loads Zod Mini’s English messages'() {
    ok(scaffoldMain('Demo', 'demo').includes('z.config(z.locales.en());'));
  },

  // A Zod params schema makes the compiler import the app in a worker with a stubbed DOM.
  // An html`` template at module scope builds a <template> on import and dies there,
  // taking the whole manifest with it — so the template must sit inside App().
  'the html template stays inside App(), never at module scope'() {
    const src = scaffoldMain('Demo', 'demo');
    const fn = src.indexOf('function App()');
    const template = src.indexOf('html`');
    ok(fn !== -1, 'the scaffold defines App()');
    ok(template !== -1, 'the scaffold uses an html template');
    ok(template > fn, 'the template is evaluated inside App(), not on import');
  },
});

const diagnosticsSuite = suite('parse-diagnostics', {
  'a tsc error line becomes a structured diagnostic'() {
    eq(parseDiagnostics("src/main.ts(12,5): error TS2304: Cannot find name 'x'."), [
      {
        file: 'src/main.ts',
        line: 12,
        column: 5,
        code: 'TS2304',
        message: "Cannot find name 'x'.",
        severity: 'error',
      },
    ]);
  },

  'warnings keep their severity'() {
    eq(parseDiagnostics('src/a.ts(3,1): warning TS6133: Unused.')[0]?.severity, 'warning');
  },

  'lines that are not diagnostics are dropped, and the rest still parse'() {
    const out = parseDiagnostics(
      [
        'Compiling...',
        'src/a.ts(1,1): error TS1: one',
        'noise',
        'src/b.ts(2,2): error TS2: two',
      ].join('\n'),
    );
    eq(
      out.map((d) => d.file),
      ['src/a.ts', 'src/b.ts'],
    );
    eq(out.length, 2, 'no phantom entries from the noise lines');
  },

  'empty output is no diagnostics'() {
    eq(parseDiagnostics(''), []);
  },
});

const edits = suite('edits', {
  // String() on an array comma-joins it, and the edit wrote that into the file silently.
  'an array of lines is joined with newlines, never commas'() {
    eq(editText(['a', 'b', ''], 'replace'), 'a\nb\n');
    eq(editText('a,b', 'replace'), 'a,b');
    eq(editText(undefined, 'replace'), undefined);
  },

  'a text param that is not a string or string lines is refused by name'() {
    throwsWith(() => editText(['a', 1], 'edits[0].replace'), 'edits[0].replace[1]');
    throwsWith(() => editText({ a: 1 }, 'search'), 'search must be a string');
    throwsWith(() => editText(3, 'replace'), 'got number');
  },

  'search mode replaces the first match only'() {
    eq(applyEdits('x\nx', [{ search: 'x', replace: 'y' }]).content, 'y\nx');
  },

  // A string replacement would expand $&, $1, $` and $' — so a replacement containing a
  // dollar sign would silently corrupt the file. The implementation passes a function.
  'a replacement containing $ is inserted literally'() {
    eq(applyEdits('abc', [{ search: 'b', replace: '$&$1' }]).content, 'a$&$1c');
  },

  'a missing replacement is an error, but an empty one deletes'() {
    throwsWith(() => applyEdits('abc', [{ search: 'b' }]), 'missing replacement text');
    eq(applyEdits('abc', [{ search: 'b', replace: '' }]).content, 'ac');
  },

  'a search string that is not present is refused'() {
    throwsWith(() => applyEdits('abc', [{ search: 'z', replace: 'y' }]), 'search string not found');
  },

  'search and a line range are mutually exclusive'() {
    throwsWith(() => applyEdits('abc', [{ search: 'b', replace: 'y', startLine: 1 }]), 'not both');
  },

  // Opt-in, and only for worker proposals: an edit written at T and applied at T+n by
  // someone else cannot be allowed to guess which match was meant.
  'requireUnique refuses an ambiguous search string and names the count'() {
    throwsWith(
      () => applyEdits('x\nx', [{ search: 'x', replace: 'y' }], { requireUnique: true }),
      'appears 2 times',
    );
    eq(
      applyEdits('x\ny', [{ search: 'y', replace: 'z' }], { requireUnique: true }).content,
      'x\nz',
    );
  },

  'requireUnique is off by default'() {
    eq(applyEdits('x\nx', [{ search: 'x', replace: 'y' }]).content, 'y\nx');
  },

  'a line range with no replacement deletes it'() {
    const out = applyEdits('a\nb\nc\nd\ne', [{ startLine: 2, endLine: 3, anchor: 'b' }]);
    eq(out.content, 'a\nd\ne');
    eq(out.removals, ['b\nc'], 'the removed text is echoed back');
  },

  'a replacement spanning several lines expands in place'() {
    eq(
      applyEdits('a\nb\nc', [{ startLine: 2, endLine: 2, anchor: 'b', replace: 'X\nY' }]).content,
      'a\nX\nY\nc',
    );
  },

  // Line numbers anchor on nothing, so a stale one would splice into the wrong place
  // silently. This is the check that makes a line-range edit safe to hand to an agent.
  'a line-range edit without an anchor is refused, and the anchor is compared trimmed'() {
    throwsWith(() => applyEdits('a\nb', [{ startLine: 1, endLine: 1 }]), 'require anchor');
    throwsWith(
      () => applyEdits('a\nb', [{ startLine: 1, endLine: 1, anchor: 'zzz', replace: 'q' }]),
      'anchor mismatch',
    );
    eq(
      applyEdits('a\n    b\nc', [{ startLine: 2, endLine: 2, anchor: 'b', replace: 'B' }]).content,
      'a\nB\nc',
    );
  },

  'an out-of-range line range is refused rather than clamped'() {
    throwsWith(() => applyEdits('a\nb', [{ startLine: 0, anchor: 'a' }]), 'invalid line range');
    throwsWith(
      () => applyEdits('a\nb', [{ startLine: 3, endLine: 2, anchor: 'a' }]),
      'invalid line range',
    );
    throwsWith(
      () => applyEdits('a\nb', [{ startLine: 5, anchor: 'a' }]),
      'past the end of the file',
    );
  },

  // An endLine past EOF is the one that clamps: "to the end" is unambiguous.
  'an endLine past the end of the file runs to the end'() {
    const out = applyEdits('a\nb\nc\nd\ne', [{ startLine: 4, endLine: 99, anchor: 'd' }]);
    eq(out.content, 'a\nb\nc');
    eq(out.removals, ['d\ne']);
  },

  'later edits in a batch see the text earlier ones left behind'() {
    const out = applyEdits('one\ntwo\nthree', [
      { search: 'one', replace: '1' },
      { startLine: 2, endLine: 2, anchor: 'two', replace: '2' },
    ]);
    eq(out.content, '1\n2\nthree');
  },

  'a failing edit names its index within the batch'() {
    throwsWith(
      () =>
        applyEdits('one\ntwo', [
          { search: 'one', replace: '1' },
          { search: 'nope', replace: 'x' },
          { search: 'two', replace: '2' },
        ]),
      'edit 2 of 3',
    );
  },

  'a lone edit is not labelled as one of one'() {
    throwsWith(
      () => applyEdits('a', [{ search: 'z', replace: 'y' }]),
      'edit: search string not found',
    );
  },

  'countOccurrences counts non-overlapping matches'() {
    eq(countOccurrences('aaaa', 'aa'), 2, 'non-overlapping');
    eq(countOccurrences('aaa', 'a'), 3);
    eq(countOccurrences('abc', 'z'), 0);
    eq(countOccurrences('abc', ''), 0, 'an empty search matches nothing, not everything');
  },
});

const removedText = suite('removed-text', {
  'short text passes through untouched'() {
    eq(truncateRemoved('short'), 'short');
    eq(truncateRemoved('x'.repeat(500)).length, 500, 'exactly at the cap is not truncated');
  },

  // Both edges are kept: a wrong splice is usually visible at one of them, and both
  // edges together beat twice as much head.
  'long text keeps both edges and states how much was elided'() {
    const out = truncateRemoved('0123456789', 5);
    ok(out.startsWith('012'), `head kept: ${JSON.stringify(out)}`);
    ok(out.endsWith('89'), `tail kept: ${JSON.stringify(out)}`);
    ok(out.includes('[5 chars elided]'), `elision counted: ${JSON.stringify(out)}`);
  },

  'one removal formats as itself; several share the budget and are labelled'() {
    eq(formatRemoved(['abc']), 'abc');
    const many = formatRemoved(['a', 'b']);
    ok(many.includes('edit 1'), many);
    ok(many.includes('edit 2'), many);
    ok(many.includes('a') && many.includes('b'), many);
  },

  'a big batch stays bounded'() {
    const removals = Array.from({ length: 20 }, () => 'x'.repeat(5000));
    const out = formatRemoved(removals);
    ok(out.length < 20 * 300, `expected a bounded result, got ${out.length} chars`);
  },
});

const diff = suite('diff', {
  // A no-op write must be distinguishable from a rewrite, or the Changes panel records
  // an empty diff for every autosave.
  'identical text is 0/0 and no ranges'() {
    eq(diffStats('a\nb\n', 'a\nb\n'), { added: 0, removed: 0 });
    eq(changedLineRanges('a\nb\n', 'a\nb\n'), []);
  },

  'a pure insertion counts only additions'() {
    eq(diffStats('a\n', 'a\nb\n'), { added: 1, removed: 0 });
  },

  'a modification counts one of each'() {
    eq(diffStats('a\nb\nc\n', 'a\nB\nc\n'), { added: 1, removed: 1 });
  },

  // A removal and an insertion in the same place are one edit to a reader, not two.
  'a modification merges into a single range, numbered in the new text'() {
    eq(changedLineRanges('a\nb\nc\n', 'a\nB\nc\n'), [{ start: 2, end: 2 }]);
  },

  'ranges read the way a reader writes them'() {
    eq(formatLineRanges([]), '');
    eq(
      formatLineRanges([
        { start: 12, end: 12 },
        { start: 40, end: 44 },
      ]),
      '12, 40-44',
    );
  },

  'an overflowing range list states the overflow instead of dropping it'() {
    eq(
      formatLineRanges(
        [
          { start: 1, end: 1 },
          { start: 3, end: 3 },
          { start: 5, end: 5 },
        ],
        2,
      ),
      '1, 3, +1 more',
    );
  },

  'a patch names the file and both sides of the change'() {
    const patch = buildPatch('f.ts', 'a\n', 'b\n');
    ok(patch.includes('f.ts'), patch);
    ok(patch.includes('-a'), patch);
    ok(patch.includes('+b'), patch);
  },

  // Cutting mid-hunk is deliberate: diff2html renders a short hunk, and dropping whole
  // hunks would lose the top of a large rewrite, which is what a reader looks at first.
  'truncation reports the full length so the caller can say how much is hidden'() {
    eq(truncatePatch('a\nb\nc', 5), { patch: 'a\nb\nc', truncated: false, totalLines: 3 });
    eq(truncatePatch('a\nb\nc\nd', 2), { patch: 'a\nb', truncated: true, totalLines: 4 });
  },
});

const compileStatus = suite('compile-status', {
  'a bundle that never succeeded decides the verdict alone'() {
    eq(resolveCompileStatus('idle', 'clean'), 'idle');
    eq(resolveCompileStatus('compiling', 'clean'), 'compiling');
    eq(resolveCompileStatus('error', 'clean'), 'error');
  },

  // The whole reason this reducer exists. "It built and nobody type checked the current
  // bytes" is a third answer, and reporting it as success once waved a project with six
  // live type errors through as clean.
  'built but unchecked is neither success nor error'() {
    eq(resolveCompileStatus('success', 'unknown'), 'unchecked');
  },

  'both halves clean is the only success'() {
    eq(resolveCompileStatus('success', 'clean'), 'success');
    eq(resolveCompileStatus('success', 'errors'), 'error');
  },
});

const appManifest = suite('app-manifest', {
  'a patch bump raises only the patch number'() {
    eq(bumpPatch('1.2.3'), { from: '1.2.3', to: '1.2.4', restarted: false });
    eq(bumpPatch('0.9.9').to, '0.9.10', 'no carry into minor');
  },

  'a prerelease or build suffix is dropped by the bump'() {
    eq(bumpPatch('1.2.3-beta.1').to, '1.2.4');
    eq(bumpPatch('1.2.3+sha.abc').to, '1.2.4');
  },

  // Restarting must be reported, or a garbled version silently becomes 0.0.1.
  'a missing or non-semver version restarts at 0.0.1 and says so'() {
    eq(bumpPatch(undefined), { from: null, to: '0.0.1', restarted: true });
    eq(bumpPatch('1.2'), { from: '1.2', to: '0.0.1', restarted: true });
    eq(bumpPatch('v1.2.3').restarted, true);
    eq(bumpPatch(3), { from: '3', to: '0.0.1', restarted: true });
  },

  'setting the version keeps other fields, key order and trailing newline'() {
    const out = withAppJsonVersion(
      '{\n  "appId": "demo",\n  "version": "1.0.0",\n  "icon": "x"\n}\n',
      '1.0.1',
    );
    eq(out, '{\n  "appId": "demo",\n  "version": "1.0.1",\n  "icon": "x"\n}\n');
    eq(
      withAppJsonVersion('{"appId":"demo"}', '0.0.1'),
      '{\n  "appId": "demo",\n  "version": "0.0.1"\n}',
    );
  },

  'an app.json that is not a JSON object is refused'() {
    throwsWith(() => withAppJsonVersion('{ nope', '1.0.0'), 'not valid JSON');
    throwsWith(() => withAppJsonVersion('[1]', '1.0.0'), 'not a JSON object');
  },

  // The rule that stops a deploy shipping the installed version number again.
  'a deploy at or below the installed version bumps one patch above the higher'() {
    const same = planDeployVersion('1.6.2', '1.6.2');
    eq(same.version, '1.6.3');
    eq(same.bumped?.from, '1.6.2');
    eq(same.bumped?.to, '1.6.3');
    ok(same.bumped?.reason.includes('already installed'), 'reason names the collision');
    eq(planDeployVersion('1.6.0', '1.6.2').version, '1.6.3', 'continues from installed');
    eq(planDeployVersion(null, '2.0.0').version, '2.0.1', 'no project version');
  },

  'a hand-set version above the installed one is kept'() {
    eq(planDeployVersion('2.0.0', '1.6.2'), { version: '2.0.0' });
    eq(planDeployVersion('1.6.3-beta.1', '1.6.2'), { version: '1.6.3-beta.1' });
    eq(planDeployVersion('1.10.0', '1.9.9'), { version: '1.10.0' }, 'numeric, not lexical');
    eq(planDeployVersion('1.6.2', '1.6.2-rc.1'), { version: '1.6.2' }, 'a release outranks its rc');
  },

  'nothing installed, or an installed version that is not semver, leaves it alone'() {
    eq(planDeployVersion('1.0.0', null), { version: '1.0.0' });
    eq(planDeployVersion(null, null), { version: null });
    eq(planDeployVersion('1.0.0', 'latest'), { version: '1.0.0' });
  },

  'bump: false deploys as written, even over the same installed version'() {
    eq(planDeployVersion('1.6.2', '1.6.2', false), { version: '1.6.2' });
  },

  'bump: true always raises one patch step, from the higher of the two'() {
    eq(planDeployVersion('2.0.0', '1.6.2', true).version, '2.0.1');
    eq(planDeployVersion('1.6.0', '1.6.2', true).version, '1.6.3');
    eq(planDeployVersion('1.0.0', null, true).version, '1.0.1');
    const restarted = planDeployVersion(null, null, true);
    eq(restarted.version, '0.0.1');
    eq(restarted.bumped?.restarted, true);
  },

  'the installed version is found bare or wrapped in content'() {
    eq(installedVersionOf({ id: 'x', version: '1.6.2' }), '1.6.2');
    eq(installedVersionOf({ content: { version: '1.6.2' } }), '1.6.2');
    eq(installedVersionOf(null), null);
    eq(installedVersionOf({ version: 3 }), null);
  },

  'manifestString answers null rather than throwing'() {
    eq(manifestString('{"appId":"demo"}', 'appId'), 'demo');
    eq(manifestString('{"version":3}', 'version'), null, 'a non-string is not a string field');
    eq(manifestString('garbage', 'appId'), null);
    eq(manifestString(null, 'appId'), null);
  },
});

const identifier = suite('identifier', {
  'finds the whole identifier from any offset inside it, or just after it'() {
    const text = 'const a = 1;\n  setBlocks($x);';
    const at = text.indexOf('Blocks');
    eq(identifierAt(text, at), {
      name: 'setBlocks',
      line: 2,
      column: 3,
      start: at - 3,
      end: at + 6,
    });
    eq(identifierAt(text, at + 6)?.name, 'setBlocks', 'caret right after the name');
    eq(identifierAt(text, text.indexOf('$x') + 1)?.name, '$x');
  },

  'whitespace, punctuation, numbers and reserved words are not symbols'() {
    const text = 'const a = 12 ;';
    eq(identifierAt(text, 0), null, 'keyword');
    eq(identifierAt(text, text.indexOf('12') + 1), null, 'number');
    eq(identifierAt(text, text.indexOf('=')), null, 'operator between spaces');
    eq(identifierAt(text, 99), null, 'out of range');
    eq(identifierAt(text, text.indexOf('a'))?.name, 'a');
  },

  'lookups are offered only where the language service resolves: src/**/*.ts'() {
    ok(isReferenceLookupPath('src/ui/editor.ts'));
    ok(!isReferenceLookupPath('src/styles/editor.css'));
    ok(!isReferenceLookupPath('agent/prompt.md'));
    ok(!isReferenceLookupPath('src/types.d.ts'));
    ok(!isReferenceLookupPath(null));
  },
});

const references = suite('references', {
  'the hovered usage and the declaration are both dropped; the declaration becomes the jump target'() {
    const out = otherReferences(
      {
        references: [
          { file: 'src/a.ts', line: 1, column: 7 },
          { file: 'src/a.ts', line: 5, column: 3 },
          { file: 'src/b.ts', line: 2, column: 1 },
        ],
        definitions: [{ file: 'src/a.ts', line: 1, column: 7 }],
        totalReferences: 3,
        files: 2,
      },
      { file: 'src/a.ts', line: 5, column: 1, length: 5 },
    );
    eq(out.total, 1);
    eq(out.files, 1);
    eq(
      out.references.map((r) => [r.file, r.line]),
      [['src/b.ts', 2]],
    );
    eq(out.definition, { file: 'src/a.ts', line: 1, column: 7 });
    eq(out.declaredHere, false);
    eq(
      otherReferencesSummary(out.total, out.files, out.declaredHere),
      '1 other reference in 1 file',
    );
  },

  'hovering the declaration says so and lists only real usages'() {
    const out = otherReferences(
      {
        references: [
          { file: 'src/a.ts', line: 1, column: 17, isDefinition: true },
          { file: 'src/a.ts', line: 9, column: 3 },
          { file: 'src/b.ts', line: 4, column: 5 },
          { file: 'src/c.ts', line: 2, column: 1 },
        ],
        definitions: [{ file: 'src/a.ts', line: 1, column: 17 }],
        totalReferences: 4,
      },
      { file: 'src/a.ts', line: 1, column: 17, length: 8 },
    );
    eq(out.declaredHere, true);
    eq(out.total, 3);
    eq(out.files, 3);
    eq(
      out.references.map((r) => r.line),
      [9, 4, 2],
    );
    eq(otherReferencesSummary(out.total, out.files, out.declaredHere), '3 references in 3 files');
  },

  'a declaration line is never a usage, even when its column differs from definitions'() {
    const out = otherReferences(
      {
        references: [
          { file: 'src/a.ts', line: 3, column: 1 },
          { file: 'src/b.ts', line: 8, column: 2 },
        ],
        definitions: [{ file: 'src/a.ts', line: 3, column: 14 }],
        totalReferences: 2,
      },
      { file: 'src/b.ts', line: 20, column: 1, length: 3 },
    );
    eq(
      out.references.map((r) => [r.file, r.line]),
      [['src/b.ts', 8]],
    );
    eq(out.total, 1);
  },

  'only the hovered declaration means no references'() {
    const out = otherReferences(
      {
        references: [{ file: 'src/a.ts', line: 1, column: 7, isDefinition: true }],
        totalReferences: 1,
      },
      { file: 'src/a.ts', line: 1, column: 7, length: 3 },
    );
    eq(out.references, []);
    eq(out.declaredHere, true);
    eq(otherReferencesSummary(out.total, out.files, out.declaredHere), 'No references');
    eq(otherReferencesSummary(0, 0), 'No other references');
    eq(otherReferencesSummary(1, 1), '1 other reference in 1 file');
    eq(otherReferencesSummary(3, 2), '3 other references in 2 files');
  },

  'a clipped list still counts what the cap cut off'() {
    const out = otherReferences(
      {
        references: [{ file: 'src/a.ts', line: 1, column: 1 }],
        totalReferences: 250,
        files: 9,
        truncated: true,
      },
      { file: 'src/a.ts', line: 1, column: 1, length: 4 },
    );
    eq([out.total, out.files], [249, 9]);
  },
});

const sourceScan = suite('source-scan', {
  'a comment-only edit is classified as comments'() {
    const before = 'const a = 1; // old note\n/* block */\nexport { a };\n';
    const after = 'const a = 1; // new, longer note\n/**\n * rewritten block\n */\nexport { a };\n';
    eq(classifyChange('src/x.ts', before, after), 'comments');
  },

  'a string or code change is code'() {
    eq(classifyChange('src/x.ts', "const a = 'x // y';", "const a = 'x // z';"), 'code');
    eq(classifyChange('src/x.ts', 'const a = 1;', 'const a = 2;'), 'code');
    eq(
      classifyChange('src/x.ts', 'const u = `a ${b /* c */} d`;', 'const u = `a ${b} e`;'),
      'code',
    );
  },

  'a comment marker inside a string or regex is not a comment'() {
    const s = scanJs("const u = 'http://x'; const r = /\\/\\*/g; // real");
    eq(
      s.comments.map((c) => c.text.trim()),
      ['real'],
    );
    ok(s.code.includes("'http://x'"), 'string kept');
  },

  'newline versus space still matters after a comment is removed'() {
    eq(classifyChange('src/x.ts', 'a\n// c\nb', 'a\nb'), 'comments');
    eq(classifyChange('src/x.ts', 'a\nb', 'a b'), 'code');
  },

  'css comments, markdown outside src, and tsx'() {
    eq(classifyChange('src/a.css', '.a{color:red}/* x */', '.a{color:red}/* y */'), 'comments');
    eq(classifyChange('src/a.css', '.a{color:red}', '.a{color:blue}'), 'code');
    eq(classifyChange('AGENTS.md', 'a', 'b'), 'docs');
    eq(classifyChange('src/notes.md', 'a', 'b'), 'code');
    eq(classifyChange('src/v.tsx', 'a // x', 'a // y'), 'code');
  },

  'stale file references in comments and markdown'() {
    const paths = ['src/lib/edits.ts', 'src/main.ts', 'AGENTS.md'];
    const refs = findStaleFileRefs(
      [
        { path: 'src/main.ts', text: "// see lib/edits.ts and actions.ts\nconst p = 'gone.ts';" },
        {
          path: 'AGENTS.md',
          text: 'Uses `src/main.ts`.\nOld: `src/ui/old.ts`; server: packages/server/x.ts',
        },
      ],
      paths,
    );
    eq(
      refs.map((r) => `${r.file}:${r.line} ${r.ref}`),
      ['src/main.ts:1 actions.ts', 'AGENTS.md:2 src/ui/old.ts'],
    );
  },

  'a missing file under a project directory is reported'() {
    const refs = findStaleFileRefs(
      [{ path: 'AGENTS.md', text: 'see `src/ui/old.ts`' }],
      ['src/ui/new.ts', 'AGENTS.md'],
    );
    eq(
      refs.map((r) => r.ref),
      ['src/ui/old.ts'],
    );
  },

  'selector classes skip declaration bodies and at-rule preludes'() {
    const css =
      '.a, .b:hover > .c { background: url(x.png); }\n@media (min-width: 1.5em) { .d { top: .5rem } }';
    eq(cssSelectorClasses(css).sort(), ['a', 'b', 'c', 'd']);
  },

  'markup classes come from class attributes and classList'() {
    const src =
      "html`<div class=\"row ${x} y-btn\">`; el.classList.add('open'); const o = { class: 'tag' };";
    eq(markupClasses(src).sort(), ['open', 'row', 'tag', 'y-btn']);
  },

  'css class report: unused, unstyled and unknown SDK names'() {
    const report = cssClassReport(
      [{ path: 'src/a.css', text: '.row{} .dead{} .kind-open{} .open{}' }],
      [
        {
          path: 'src/v.ts',
          text: "html`<i class=\"row bare y-nope y-btn\">`; el.classList.add('open'); const k = 'kind-' + x;",
        },
      ],
      ['y-btn'],
    );
    eq(
      report.unused.map((u) => u.name),
      ['dead'],
    );
    eq(
      report.unstyled.map((u) => u.name),
      ['bare'],
    );
    eq(
      report.unknownSdk.map((u) => u.name),
      ['y-nope'],
    );
  },

  'files named in a task: paths, directories, globs and bare names'() {
    const files = [
      { path: 'src/ui', isDirectory: true },
      { path: 'src/ui/a.ts', bytes: 10 },
      { path: 'src/ui/b.ts', bytes: 20 },
      { path: 'src/lib/c.ts', bytes: 30 },
      { path: 'src/main.ts', bytes: 40 },
      { path: 'AGENTS.md', bytes: 50 },
    ];
    eq(
      filesNamedInTask('Review src/ui/ and src/lib/*.ts, then main.ts. Also AGENTS.md.', files).map(
        (f) => f.path,
      ),
      ['AGENTS.md', 'src/lib/c.ts', 'src/main.ts', 'src/ui/a.ts', 'src/ui/b.ts'],
    );
    eq(filesNamedInTask('nothing here', files), []);
  },

  'split by size keeps order and caps each group'() {
    const f = (path: string, bytes: number) => ({ path, bytes });
    eq(
      splitBySize([f('a', 60), f('b', 50), f('c', 200), f('d', 10)], 100).map((g) =>
        g.map((x) => x.path),
      ),
      [['a'], ['b'], ['c'], ['d']],
    );
    eq(splitBySize([f('a', 30), f('b', 30), f('c', 30)], 100).length, 1);
  },
});

const formatWithin = suite('format-within', {
  'only hunks on touched lines are taken'() {
    const current = 'a  =  1\nx\nb=2\ny\nc  =  3\n';
    const formatted = 'a = 1\nx\nb = 2\ny\nc = 3\n';
    eq(
      applyHunksWithin(current, formatted, [{ start: 3, end: 3 }]),
      'a  =  1\nx\nb = 2\ny\nc  =  3\n',
    );
  },

  'no touched lines leaves the file alone'() {
    eq(applyHunksWithin('x  \n', 'x\n', []), 'x  \n');
  },

  'every line touched equals the full format'() {
    const current = 'a  =  1\nb=2\n';
    const formatted = 'a = 1\nb = 2\n';
    eq(applyHunksWithin(current, formatted, [{ start: 1, end: 2 }]), formatted);
  },
});

const previewShape = suite('preview-shape', {
  'a short grep line comes back whole'() {
    eq(clipMatchLine('const x = 1;', 'x'), 'const x = 1;');
  },

  'a long grep line is cut around the match, both cuts marked'() {
    const line = 'a'.repeat(5000) + 'NEEDLE' + 'b'.repeat(5000);
    const out = clipMatchLine(line, 'NEEDLE', 100);
    ok(out.includes('NEEDLE'), 'match kept');
    ok(out.startsWith('…[+'), 'head cut marked');
    ok(out.endsWith(' chars]'), 'tail cut marked');
    ok(out.length < 140, `clipped to ~100 chars, got ${out.length}`);
  },

  'a match at the head is not given a head marker'() {
    const out = clipMatchLine('NEEDLE' + 'x'.repeat(1000), 'NEEDLE', 50);
    ok(out.startsWith('NEEDLE'), out.slice(0, 20));
  },

  'a pattern JS cannot compile still clips, from the head'() {
    const out = clipMatchLine('y'.repeat(1000), '(?<', 50);
    ok(out.startsWith('y'.repeat(50)), 'head kept');
    ok(out.length < 80, 'clipped');
  },

  'pickFields keeps the named fields and reports missing ones'() {
    const r = pickFields({ tracks: [1], levels: null, effects: {} }, ['levels', 'nope']);
    eq(r?.value, { levels: null });
    eq(r?.missing, ['nope']);
  },

  'pickFields refuses values with no fields'() {
    eq(pickFields([1, 2], ['0']), null);
    eq(pickFields(null, ['a']), null);
    eq(pickFields(3, ['a']), null);
  },

  'pickPaths reads dot-paths, array indexes and lengths'() {
    const value = { saved: { verts: 8 }, meshes: [{ name: 'a' }, { name: 'b' }], none: null };
    eq(pickPaths(value, ['saved.verts', 'meshes.1.name', 'meshes.length', 'none']), {
      'saved.verts': 8,
      'meshes.1.name': 'b',
      'meshes.length': 2,
      none: null,
    });
  },

  'pickPaths * takes a field from every element of an array state'() {
    const papers = [
      { id: 1, source: 'arxiv', abstract: 'long' },
      { id: 2, source: 'hf', abstract: 'long' },
    ];
    eq(pickPaths(papers, ['*.id', '*.source']), { '*.id': [1, 2], '*.source': ['arxiv', 'hf'] });
  },

  'pickPaths * nests, and keeps one entry per element'() {
    const value = { rows: [{ tags: [{ n: 'x' }, { n: 'y' }], id: 1 }, { tags: [] }] };
    eq(pickPaths(value, ['rows.*.tags.*.n']), { 'rows.*.tags.*.n': [['x', 'y'], []] });
    eq(pickPaths(value, ['rows.*.id']), { 'rows.*.id': [1, MISSING] });
  },

  'pickPaths marks a path that matched nothing, and an empty array is not one'() {
    eq(pickPaths({ a: 1 }, ['b', 'a.b', '*.a']), {
      b: MISSING,
      'a.b': MISSING,
      '*.a': MISSING,
    });
    eq(pickPaths([{ id: 1 }, { id: 2 }], ['*.nope']), { '*.nope': MISSING });
    eq(pickPaths([], ['*.id']), { '*.id': [] });
    eq(pickPaths('text', ['length']), { length: MISSING });
    eq(pickPaths({}, ['toString']), { toString: MISSING });
  },

  'pickPaths reads * on an object as an ordinary key'() {
    eq(pickPaths({ '*': { a: 1 } }, ['*.a']), { '*.a': 1 });
  },

  'summarizeSamples ranges every numeric leaf by path'() {
    const r = summarizeSamples([
      { levels: { master: 0.2 }, tracks: [{ gain: 1 }], name: 'a' },
      { levels: { master: 0.9 }, tracks: [{ gain: 0.5 }], name: 'b' },
      { levels: null, tracks: [{ gain: 0.7 }] },
    ]);
    eq(r.numeric['levels.master'], { min: 0.2, max: 0.9, last: 0.9, n: 2 });
    eq(r.numeric['tracks.0.gain'], { min: 0.5, max: 1, last: 0.7, n: 3 });
    eq(r.numeric['name'], undefined);
  },

  'summarizeSamples handles a bare number'() {
    eq(summarizeSamples([3, 1, 2]).numeric['(value)'], { min: 1, max: 3, last: 2, n: 3 });
  },

  'collapseAuditText flattens and cuts'() {
    eq(collapseAuditText('a\n  b'), 'a b');
    const long = collapseAuditText('z'.repeat(500), 10);
    eq(long, 'zzzzzzzzzz… (500 chars)');
  },
});

const SR = 48000;

function sine(hz: number, dbfs: number, sec: number): Float32Array {
  const a = 10 ** (dbfs / 20);
  const x = new Float32Array(SR * sec);
  for (let i = 0; i < x.length; i++) x[i] = a * Math.sin((2 * Math.PI * hz * i) / SR);
  return x;
}

/** Decaying 5 ms bursts on a beat grid, from a fixed-seed generator so the suite is deterministic. */
function clicks(bpm: number, sec: number): Float32Array {
  const x = new Float32Array(SR * sec);
  let seed = 7;
  const rand = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) * 2 - 1;
  const period = Math.round((SR * 60) / bpm);
  for (let start = 0; start < x.length; start += period) {
    for (let i = 0; i < 240 && start + i < x.length; i++)
      x[start + i] = rand() * 0.8 * (1 - i / 240);
  }
  return x;
}

const near = (actual: number | null, expected: number, tol: number, what: string) =>
  ok(
    actual !== null && Math.abs(actual - expected) <= tol,
    `${what}: expected ${expected}±${tol}, got ${actual}`,
  );

const audioAnalysis = suite('audio-analysis', {
  'K-weighting reproduces the published 48 kHz coefficients'() {
    const [shelf, hp] = kWeightingFilters(48000);
    near(shelf.b0, 1.53512485958697, 1e-9, 'shelf b0');
    near(shelf.a1, -1.69065929318241, 1e-9, 'shelf a1');
    near(hp.a2, 0.99007225036621, 1e-9, 'highpass a2');
  },

  'a -20 dBFS 1 kHz sine in both channels reads -20 LUFS'() {
    const s = sine(997, -20, 5);
    const r = analyzeAudio({ channels: [s, s], sampleRate: SR });
    near(r.integratedLufs, -20, 0.1, 'integrated');
    near(r.peakDb, -20, 0.05, 'peak');
    near(r.crestDb, 3, 0.1, 'crest of a sine');
    eq(r.stereo?.correlation, 1);
    eq(r.bandsDb.mid, 0);
  },

  'a full-scale sine in one channel reads -3.01 LUFS, at any rate'() {
    for (const sr of [44100, 96000]) {
      const x = new Float32Array(sr * 4);
      for (let i = 0; i < x.length; i++) x[i] = Math.sin((2 * Math.PI * 997 * i) / sr);
      near(analyzeAudio({ channels: [x], sampleRate: sr }).integratedLufs, -3, 0.1, `${sr} Hz`);
    }
  },

  'silence has no loudness and is all silence'() {
    const r = analyzeAudio({ channels: [new Float32Array(SR * 2)], sampleRate: SR });
    eq(r.integratedLufs, null);
    eq(r.peakDb, null);
    eq(r.silence.silentPct, 100);
  },

  'leading and trailing silence, and anti-phase, are reported'() {
    const tone = sine(200, -10, 2);
    const l = new Float32Array(SR * 4);
    const r = new Float32Array(SR * 4);
    l.set(tone, SR);
    r.set(
      tone.map((v) => -v),
      SR,
    );
    const rep = analyzeAudio({ channels: [l, r], sampleRate: SR });
    near(rep.silence.leadingSec, 1, 0.05, 'leading');
    near(rep.silence.trailingSec, 1, 0.05, 'trailing');
    eq(rep.stereo?.correlation, -1);
  },

  'tempo of a click track'() {
    near(
      analyzeAudio({ channels: [clicks(120, 10)], sampleRate: SR }).tempo?.bpm ?? null,
      120,
      1,
      '120',
    );
    near(
      analyzeAudio({ channels: [clicks(140, 10)], sampleRate: SR }).tempo?.bpm ?? null,
      140,
      1.5,
      '140',
    );
  },

  'a track under four seconds gets no tempo rather than a guess'() {
    eq(analyzeAudio({ channels: [clicks(120, 3)], sampleRate: SR }).tempo, null);
  },

  'compareReports is B minus A'() {
    const quiet = sine(997, -20, 3);
    const loud = sine(997, -14, 3);
    const d = compareReports(
      analyzeAudio({ channels: [quiet], sampleRate: SR }),
      analyzeAudio({ channels: [loud], sampleRate: SR }),
    );
    near(d.integratedLufs, 6, 0.1, 'loudness delta');
    near(d.peakDb, 6, 0.05, 'peak delta');
    eq(d['bandsDb.mid'], 0);
  },
});

const testReport = suite('test-report', {
  'the test window is answerable by app_eval and distinct from the preview'() {
    const id = testWindowIdFor('42');
    ok(id.startsWith('devtools-preview-'), 'app_eval gate prefix');
    ok(id !== previewWindowIdFor('42'), 'never the preview window');
  },
  'a report arrives as an object, JSON text, or JSON-quoted JSON text'() {
    const report = { pass: true, total: 1, passed: 1, failed: 0, skipped: 0, durationMs: 3 };
    eq(parseTestReport(report)?.passed, 1);
    eq(parseTestReport(JSON.stringify(report))?.pass, true);
    eq(parseTestReport(JSON.stringify(JSON.stringify(report)))?.total, 1);
    eq(parseTestReport(JSON.stringify(report))?.failures, []);
  },
  'anything that is not a report is null, never a pass'() {
    eq(parseTestReport(undefined), null);
    eq(parseTestReport('undefined'), null);
    eq(parseTestReport({ pass: true }), null);
    eq(parseTestReport('{"pass":"yes","total":1,"passed":1,"failed":0,"skipped":0}'), null);
  },
  'a stack keeps the message and the project frames, not the runner'() {
    const page = 'http://localhost:8000/api/storage/apps/devtools/projects/9/dist/test.html';
    const error = [
      'AssertionError: Expected 4 to be 5',
      `    at assert (${page}:900:13)`,
      `    at out.<computed> [as toBe] (${page}:903:98)`,
      `    at <anonymous> (${page}:120:40)`,
      `    at async withTimeout (${page}:700:5)`,
      `    at async __run (${page}:760:9)`,
      `    at async Object.run (${page}:812:24)`,
    ].join('\n');
    eq(
      trimTestError(error),
      ['AssertionError: Expected 4 to be 5', '    at <anonymous> (test.html:120:40)'].join('\n'),
    );
  },
});

const AGENTS_FIXTURE = [
  '# AGENTS.md — Demo', // 1
  '', // 2
  '## Engine', // 3
  'renders audio', // 4
  '### Offline renders', // 5
  'schedule ahead', // 6
  '```sh', // 7
  '# not a heading', // 8
  '```', // 9
  '## MusicXML import', // 10
  'parser notes', // 11
  '## MusicXML export', // 12
  'writer notes', // 13
  '',
].join('\n');

const cloneSummary = suite('clone-summary', {
  'outline lists headings with their section spans, skipping fenced code'() {
    eq(markdownOutline(AGENTS_FIXTURE), [
      { heading: '# AGENTS.md — Demo', line: 1, lines: 13 },
      { heading: '## Engine', line: 3, lines: 7 },
      { heading: '### Offline renders', line: 5, lines: 5 },
      { heading: '## MusicXML import', line: 10, lines: 2 },
      { heading: '## MusicXML export', line: 12, lines: 2 },
    ]);
  },
  'outline respects maxLevel'() {
    eq(
      markdownOutline(AGENTS_FIXTURE, 2).map((h) => h.line),
      [1, 3, 10, 12],
    );
  },
  'section: an exact heading wins, subsections included'() {
    eq(markdownSection(AGENTS_FIXTURE, 'engine'), {
      startLine: 3,
      endLine: 9,
      heading: '## Engine',
    });
  },
  'section: a unique substring matches; leading #s are ignored'() {
    eq(markdownSection(AGENTS_FIXTURE, '### offline'), {
      startLine: 5,
      endLine: 9,
      heading: '### Offline renders',
    });
  },
  'section: an ambiguous substring is refused with both candidates named'() {
    const r = markdownSection(AGENTS_FIXTURE, 'musicxml');
    ok('error' in r, 'refused');
    ok('error' in r && r.error.includes('MusicXML import') && r.error.includes('MusicXML export'));
  },
  'section: no match names the headings that do exist'() {
    const r = markdownSection(AGENTS_FIXTURE, 'pack pins');
    ok('error' in r && r.error.includes('"Engine"'));
  },
  'summary: totals, largest by bytes, two-level rollup, directories ignored'() {
    const s = summarizeFiles([
      { path: 'app.json', lines: 10, bytes: 200 },
      { path: 'src', isDirectory: true },
      { path: 'src/main.ts', lines: 50, bytes: 1500 },
      { path: 'src/engine/render.ts', lines: 300, bytes: 9000 },
      { path: 'src/engine/fx/reverb.ts', lines: 100, bytes: 3000 },
      { path: 'src/assets/logo.png', bytes: 40000 },
    ]);
    eq(s.size.files, 5);
    eq(s.size.lines, 460);
    eq(s.size.bytes, 53700);
    eq(
      s.size.largest.map((f) => f.path),
      [
        'src/assets/logo.png',
        'src/engine/render.ts',
        'src/engine/fx/reverb.ts',
        'src/main.ts',
        'app.json',
      ],
    );
    eq(s.size.largest[0], { path: 'src/assets/logo.png', bytes: 40000 });
    eq(s.tree, {
      '.': { files: 1, lines: 10, bytes: 200 },
      src: { files: 1, lines: 50, bytes: 1500 },
      'src/assets': { files: 1, lines: 0, bytes: 40000 },
      'src/engine': { files: 2, lines: 400, bytes: 12000 },
    });
  },
  'protocol locations group by file, ordered by line'() {
    eq(
      groupByFile({
        exportStems: { file: 'src/protocol/songs.ts', line: 140 },
        importScore: { file: 'src/protocol/musicxml.ts', line: 12 },
        renderAudio: { file: 'src/protocol/songs.ts', line: 116 },
      }),
      {
        'src/protocol/musicxml.ts': { importScore: 12 },
        'src/protocol/songs.ts': { renderAudio: 116, exportStems: 140 },
      },
    );
  },
});

const totals = suite('file-totals', {
  'fileTotals counts files, and binaries apart, without listing any'() {
    eq(
      fileTotals([
        { path: 'src', isDirectory: true },
        { path: 'src/main.ts', lines: 10, bytes: 100 },
        { path: 'src/a.png', bytes: 5000 },
      ]),
      { fileCount: 2, lines: 10, bytes: 5100, binaryBytes: 5000 },
    );
    eq(fileTotals([]), { fileCount: 0, lines: 0, bytes: 0, binaryBytes: 0 });
  },
});

const appSource = suite('app-source', {
  'countLines counts a last line without a newline, and not a trailing newline'() {
    eq(countLines(''), 0);
    eq(countLines('a'), 1);
    eq(countLines('a\nb\n'), 2);
    eq(countLines('a\nb'), 2);
  },

  'sliceLines is 1-based, inclusive, and clamped to the file'() {
    eq(sliceLines('a\nb\nc\n', 2, 3), { content: 'b\nc', from: 2, to: 3 });
    eq(sliceLines('a\nb\nc', 0, 99), { content: 'a\nb\nc', from: 1, to: 3 });
    eq(sliceLines('a\nb\nc', 3), { content: 'c', from: 3, to: 3 });
  },

  'searchSources skips binary files, honours the glob and counts past the cap'() {
    const files = [
      { path: 'src/b.ts', content: 'x\nneedle\nneedle again' },
      { path: 'src/a.ts', content: 'needle' },
      { path: 'docs/n.md', content: 'needle' },
      { path: 'src/img.png', content: 'needle', encoding: 'base64' as const },
    ];
    const all = searchSources(files, 'needle', 'src/**/*.ts');
    eq(
      all.matches.map((m) => `${m.file}:${m.line}`),
      ['src/a.ts:1', 'src/b.ts:2', 'src/b.ts:3'],
    );
    eq(all.total, 3);
    const capped = searchSources(files, 'needle', undefined, 2);
    eq(capped.matches.length, 2);
    eq(capped.total, 4, 'the cap clips the list, not the count');
  },

  'a leading (?i) group is read as a flag, and an unsupported one is named'() {
    const files = [{ path: 'src/a.ts', content: 'Needle\nneedle\nhay' }];
    eq(searchSources(files, '(?i)NEEDLE').total, 2);
    eq(searchSources(files, '(?<=N)eedle').total, 1, 'a lookbehind is left to the engine');
    throwsWith(() => searchSources(files, '(?x)needle'), 'i, m and s');
  },
});

const permissionUses = suite('permission-uses', {
  'reads literal URIs from the verb calls, with the permission each needs'() {
    const src = [
      "import { read, invoke, del, subscribe } from '@bundled/yaar';",
      "await read<Doc>('yaar://storage/files/a.md', { lines: '1-2' });",
      "await invoke('yaar://config/settings', { action: 'set' });",
      "await del('yaar://storage/files/b.md');",
      "await subscribe('yaar://storage/files/', () => {});",
    ].join('\n');
    eq(
      verbUsesIn('src/main.ts', src).map((u) => `${u.line} ${u.verb} ${u.uri}`),
      [
        '2 read yaar://storage/files/a.md',
        '3 invoke yaar://config/settings',
        '4 delete yaar://storage/files/b.md',
        '5 read yaar://storage/files/',
      ],
    );
  },

  'follows a const in the same file, and skips a URI built at runtime'() {
    const src = [
      "const SETTINGS: string = 'yaar://config/settings' as const;",
      'await read(SETTINGS);',
      'await list(`yaar://windows/${id}`);',
    ].join('\n');
    eq(
      verbUsesIn('src/a.ts', src).map((u) => `${u.verb} ${u.uri}`),
      ['read yaar://config/settings'],
    );
  },

  'ignores comments and text inside strings, and keeps true line numbers'() {
    const src = [
      "// read('yaar://commented')",
      '/* invoke(',
      "   'yaar://block') */",
      '',
      '',
      'const s = "read(\'yaar://in/string\')";',
      "await list('yaar://storage/');",
    ].join('\n');
    eq(
      verbUsesIn('src/a.ts', src).map((u) => `${u.line} ${u.uri}`),
      ['7 yaar://storage/'],
    );
  },

  'the HTTP door: httpFetch and a cross-origin fetch, not a relative URL'() {
    const src = [
      "await httpFetch('https://api.example.com/x');",
      "await httpFetch('/api/local');",
      'await httpFetch(url);',
      "await fetch('https://example.com');",
      "await fetch('/same-origin');",
    ].join('\n');
    eq(
      verbUsesIn('src/a.ts', src).map((u) => `${u.line} ${u.via}`),
      ['1 httpFetch', '3 httpFetch', '4 fetch'],
    );
    eq(verbUsesIn('src/a.ts', src)[0].uri, 'yaar://http');
  },

  'collectVerbUses asks about each verb/URI pair once'() {
    const { uses, distinct } = collectVerbUses([
      { path: 'a.ts', text: "read('yaar://x/');\nread('yaar://x/');" },
      { path: 'b.ts', text: "read('yaar://x/');\nlist('yaar://x/');" },
    ]);
    eq(uses.length, 4);
    eq(distinct, [
      { verb: 'read', uri: 'yaar://x/' },
      { verb: 'list', uri: 'yaar://x/' },
    ]);
  },
});

const storagePolling = suite('storage-polling', {
  'an interval whose callback reads storage, inline or one call deep'() {
    const src = [
      "import { appStorage, read } from '@bundled/yaar';",
      'setInterval(async () => { setBoard(await appStorage.readJson("board.json")); }, 1000);',
      'async function refresh() { return read("yaar://apps/self/storage/board.json"); }',
      'window.setInterval(() => refresh(), 2000);',
      'setInterval(refresh, 500);',
    ].join('\n');
    eq(
      storagePollsIn('src/main.ts', src).map((p) => `${p.line} ${p.timer} ${p.read}`),
      [
        '2 setInterval appStorage.readJson(',
        '4 setInterval read("yaar://apps/self/storage',
        '5 setInterval read("yaar://apps/self/storage',
      ],
    );
  },

  'a setTimeout counts only when it re-arms the reading function'() {
    const src = [
      "const notes = appDb.collection('notes');",
      'const poll = async () => {',
      '  render(await notes.find({}));',
      '  setTimeout(poll, 1000);',
      '};',
      'function once() { appStorage.read("a.txt"); setTimeout(() => toast(), 50); }',
    ].join('\n');
    eq(
      storagePollsIn('src/store.ts', src).map((p) => `${p.line} ${p.timer} ${p.read}`),
      ['4 setTimeout notes.find('],
    );
  },

  'timers that never read storage, and reads in comments, are not reported'() {
    const src = [
      'setInterval(() => tick(clock() + 1), 1000);',
      '// setInterval(() => appStorage.read("x"), 1000);',
      'const t = "setInterval(() => appStorage.read(1))";',
      'subscribe("yaar://apps/self/storage/board.json", () => appStorage.read("board.json"));',
    ].join('\n');
    eq(storagePollsIn('src/main.ts', src), []);
  },
});

const assetImport = suite('asset-import', {
  'a PNG is copied as is unless recompress is asked for'() {
    eq(planAssetImport('shared/a/hero.png', 'src/assets/hero.png', { renamed: true }), {
      path: 'src/assets/hero.png',
      webpPath: null,
      webpRequired: false,
    });
    eq(
      planAssetImport('shared/a/hero.png', 'src/assets/hero.png', {
        recompress: true,
        renamed: true,
      }).webpPath,
      'src/assets/hero.webp',
    );
  },

  'a defaulted JPEG is renamed to follow its WebP bytes, keeping the original as fallback'() {
    eq(planAssetImport('shared/a/photo.JPG', 'src/assets/photo.JPG', { renamed: true }), {
      path: 'src/assets/photo.JPG',
      webpPath: 'src/assets/photo.webp',
      webpRequired: false,
    });
  },

  'an explicit non-WebP `to` never receives WebP bytes'() {
    eq(planAssetImport('shared/a/photo.jpg', 'src/img/photo.jpg'), {
      path: 'src/img/photo.jpg',
      webpPath: null,
      webpRequired: false,
    });
    throwsWith(
      () => planAssetImport('shared/a/hero.png', 'src/img/hero.png', { recompress: true }),
      'not a .webp name',
    );
  },

  'an explicit .webp `to` must get WebP, even when it is larger'() {
    eq(planAssetImport('shared/a/hero.png', 'src/img/hero.webp'), {
      path: 'src/img/hero.webp',
      webpPath: 'src/img/hero.webp',
      webpRequired: true,
    });
  },

  'recompress: false and non-raster sources are straight copies'() {
    eq(
      planAssetImport('shared/a/photo.jpg', 'src/assets/photo.jpg', {
        recompress: false,
        renamed: true,
      }).webpPath,
      null,
    );
    eq(planAssetImport('shared/a/run.gif', 'src/assets/run.gif', { renamed: true }).webpPath, null);
    eq(
      planAssetImport('shared/a/logo.svg', 'src/assets/logo.svg', { recompress: true }).webpPath,
      null,
    );
  },

  "appSourceRef names an installed app's file, never its storage"() {
    eq(appSourceRef('yaar://apps/mascot/src/assets/idle.png'), {
      appId: 'mascot',
      path: 'src/assets/idle.png',
    });
    eq(appSourceRef('yaar://apps/mascot/app.json'), { appId: 'mascot', path: 'app.json' });
    eq(appSourceRef('yaar://apps/mascot/storage/save.json'), null);
    eq(appSourceRef('yaar://apps/mascot/storage'), null);
    eq(appSourceRef('yaar://apps/self/src/x.png'), null);
    eq(appSourceRef('yaar://apps/mascot'), null);
    eq(appSourceRef('yaar://storage/shared/x.png'), null);
    eq(appSourceRef('src/x.png'), null);
  },

  'base64ByteLength counts decoded bytes, padding included'() {
    eq(base64ByteLength(''), 0);
    eq(base64ByteLength('YQ=='), 1);
    eq(base64ByteLength('YWI='), 2);
    eq(base64ByteLength('YWJj'), 3);
    eq(base64ByteLength('YWJj\nZA=='), 4);
  },
});

const grepPaging = suite('grep-paging', {
  'searchSources pages past offset and still counts every hit'() {
    const files = [{ path: 'a.ts', content: 'hit\nmiss\nhit\nhit\nhit' }];
    const page = searchSources(files, 'hit', undefined, 2, { offset: 1 });
    eq(page.total, 4);
    eq(
      page.matches.map((m) => m.line),
      [3, 4],
    );
  },

  'searchSources returns context only when asked, clamped to the file'() {
    const files = [{ path: 'a.ts', content: 'one\nhit\nthree' }];
    const plain = searchSources(files, 'hit');
    eq('before' in plain.matches[0], false);
    const wide = searchSources(files, 'hit', undefined, 10, { context: 5 });
    eq(wide.matches[0].before, ['one']);
    eq(wide.matches[0].after, ['three']);
  },

  'formatGrepHits marks context, merges overlaps and separates runs'() {
    const text = formatGrepHits([
      { file: 'a', line: 2, content: 'h2', before: ['c1'], after: ['h3'] },
      { file: 'a', line: 3, content: 'h3', before: ['h2'], after: ['c4'] },
      { file: 'a', line: 9, content: 'h9', before: ['c8'], after: [] },
    ]);
    eq(text, '1-│c1\n2│h2\n3│h3\n4-│c4\n--\n8-│c8\n9│h9');
  },

  'formatGrepHits adds no separator without context'() {
    eq(
      formatGrepHits([
        { file: 'a', line: 2, content: 'x' },
        { file: 'a', line: 9, content: 'y' },
      ]),
      '2│x\n9│y',
    );
  },
});

const callers = suite('callers', {
  'a top-level caller takes the enclosing property of each call'() {
    const out = attributeCallers(
      [
        {
          caller: '(top level)',
          kind: 'module',
          file: 'src/p.ts',
          line: 1,
          calls: [
            { line: 10, column: 5 },
            { line: 20, column: 5 },
            { line: 21, column: 5 },
            { line: 30, column: 1 },
          ],
        },
      ],
      [
        { file: 'src/p.ts', line: 10, column: 5, enclosing: 'cmds.a.run' },
        { file: 'src/p.ts', line: 20, column: 5, enclosing: 'cmds.b.run' },
        { file: 'src/p.ts', line: 21, column: 5, enclosing: 'cmds.b.run' },
        { file: 'src/p.ts', line: 30, column: 1, enclosing: null },
      ],
    );
    eq(
      out.map((c) => [c.caller, c.line, c.calls.length]),
      [
        ['cmds.a.run', 10, 1],
        ['cmds.b.run', 20, 2],
        ['(top level)', 1, 1],
      ],
    );
  },

  'a named caller is left alone, and a clipped reference keeps its call'() {
    const named = { caller: 'fn', kind: 'function', file: 'a', line: 3, calls: [] };
    const top = {
      caller: '(top level)',
      kind: 'module',
      file: 'a',
      line: 1,
      calls: [{ line: 9, column: 1 }],
    };
    eq(attributeCallers([named, top], []), [named, top]);
  },
});

const previewDecoding = suite('preview-decoding', {
  'waitMs wins over timeoutMs, and neither is undefined'() {
    eq(innerWaitMs({ waitMs: 5, timeoutMs: 9 }), 5);
    eq(innerWaitMs({ timeoutMs: 9 }), 9);
    eq(innerWaitMs({}), undefined);
    eq(innerWaitMs({ waitMs: '5' }), undefined);
  },

  'decodeStateText gives the value back, and text stays text'() {
    eq(decodeStateText('{\n  "a": 1\n}'), { a: 1 });
    eq(decodeStateText('12'), 12);
    eq(decodeStateText('error: nope'), 'error: nope');
  },

  'largestFirst keeps its order through serialization'() {
    eq(Object.keys(largestFirst({ a: 1, b: 9, c: 5 })), ['b', 'c', 'a']);
  },
});

const treeDiff = suite('tree-diff', {
  'isShippedPath is src/, agent/ and the root'() {
    eq(isShippedPath('app.json'), true);
    eq(isShippedPath('src/main.ts'), true);
    eq(isShippedPath('agent/hint.md'), true);
    eq(isShippedPath('dbg/probes.json'), false);
  },

  'diffTrees reports added, removed and modified, and skips what is equal'() {
    const entries = diffTrees(
      [
        { path: 'same.ts', content: 'a\n' },
        { path: 'new.ts', content: 'x\ny\n' },
        { path: 'mod.ts', content: 'one\ntwo\n' },
      ],
      [
        { path: 'same.ts', content: 'a\n' },
        { path: 'gone.ts', content: 'z\n' },
        { path: 'mod.ts', content: 'one\n' },
      ],
    );
    eq(entries, [
      { file: 'gone.ts', status: 'removed', added: 0, removed: 1 },
      { file: 'mod.ts', status: 'modified', added: 1, removed: 0 },
      { file: 'new.ts', status: 'added', added: 2, removed: 0 },
    ]);
  },

  'a binary change is counted as bytes, with no line counts'() {
    eq(
      diffTrees(
        [{ path: 'a.png', content: 'AAAA', encoding: 'base64' }],
        [{ path: 'a.png', content: 'BBBB', encoding: 'base64' }],
      ),
      [{ file: 'a.png', status: 'modified', added: 0, removed: 0, binary: true }],
    );
  },

  'treePatch names the patches that did not fit'() {
    const current = [
      { path: 'a.ts', content: 'new\n' },
      { path: 'b.ts', content: 'new\n'.repeat(500) },
    ];
    const base = [
      { path: 'a.ts', content: 'old\n' },
      { path: 'b.ts', content: 'old\n' },
    ];
    const { diff, omitted } = treePatch(diffTrees(current, base), current, base, 400);
    ok(diff.includes('+new'), 'the small patch fits');
    eq(omitted, ['b.ts']);
  },
});

const storageReach = suite('storage-reach', {
  'finds literal commons paths in code and scripts, not self or comments'() {
    const found = findRealStoragePaths([
      {
        path: 'src/a.ts',
        text: [
          '// shared/comment/x.json',
          "const a = 'shared/self/out.wav';",
          "const b = 'shared/music-maker/out.flac';",
          'const c = `shared/${APP_ID}/out.flac`;',
        ].join('\n'),
      },
      { path: 'src/test/r.json', text: '{ "path": "yaar://storage/shared/other/x.mxl" }' },
    ]);
    eq(
      found.map((f) => [f.file, f.line, f.path]),
      [
        ['src/a.ts', 3, 'shared/music-maker/out.flac'],
        ['src/a.ts', 4, 'shared/${APP_ID}/out.flac'],
        ['src/test/r.json', 1, 'shared/other/x.mxl'],
      ],
    );
  },

  'a bare shared prefix and a path inside another word are not reach'() {
    eq(
      findRealStoragePaths([
        {
          path: 'src/a.ts',
          text: "const a = 'yaar://storage/shared/'; const b = 'unshared/x'; const c = 'a/shared/y';",
        },
      ]),
      [],
    );
  },

  'placeholders, runtime paths and app trees are not reach'() {
    eq(
      findRealStoragePaths([
        {
          path: 'src/a.ts',
          text: [
            "const a = 'a yaar://storage/... path';",
            'const b = `yaar://storage/${sourcePath}`;',
            'const c = `yaar://storage/apps/devtools/projects/${id}/x`;',
            "const d = 'yaar://storage/shared/…;';",
            "const e = 'see shared/name/file.txt.';",
          ].join('\n'),
        },
      ]).map((f) => f.path),
      ['shared/name/file.txt'],
    );
  },

  'watched directories come from the paths, the app id standing in for an interpolation'() {
    eq(
      storageDirsToWatch(
        [
          { file: 'a', line: 1, path: 'shared/${APP_ID}/x.flac' },
          { file: 'a', line: 2, path: 'shared/other/y/z.json' },
          { file: 'a', line: 3, path: 'shared/x.wav' },
          { file: 'a', line: 4, path: 'exports/a.txt' },
        ],
        'music-maker',
      ),
      ['shared/music-maker', 'shared/other', 'exports'],
    );
    eq(storageDirsToWatch([], null), []);
  },

  'diffStorageListings names what was created, changed and deleted'() {
    eq(
      diffStorageListings(
        new Map([
          ['s/a', '1|t1'],
          ['s/b', '1|t1'],
          ['s/c', '1|t1'],
        ]),
        new Map([
          ['s/a', '1|t1'],
          ['s/b', '2|t2'],
          ['s/d', '1|t3'],
        ]),
      ),
      [
        { path: 's/b', change: 'modified' },
        { path: 's/c', change: 'deleted' },
        { path: 's/d', change: 'created' },
      ],
    );
  },
});

const protocolReport = suite('protocol-report', {
  'sizes count descriptions and params, by group and largest first'() {
    const protocol: ProtocolDoc = {
      commands: {
        'a/one': { description: 'xx', params: { p: 1 } },
        'a/two': { description: 'xxxx' },
        'b/big': { description: 'x'.repeat(50) },
      },
      state: { s: { description: 'yyy' } },
    };
    const report = protocolSizeReport(protocol);
    eq(report.commands, 3);
    eq(report.state, 1);
    eq(report.descriptionChars, 59);
    eq(report.groups?.[0], { group: 'b', commands: 1, chars: 50 });
    eq(report.largest[0].name, 'b/big');
  },

  'a flat protocol has no groups'() {
    eq(protocolSizeReport({ commands: { save: {} } }).groups, undefined);
  },

  'mentions of what the protocol lacks are found, by every recognised form'() {
    const protocol: ProtocolDoc = {
      commands: {
        'files/read': {
          params: { type: 'object', properties: { path: {}, section: {} } },
        },
        'files/edit': {},
      },
      state: { project: {} },
    };
    const text = [
      'Use `files/read({ path, section })` then `files/rename`.',
      'Not a command: src/files/gone.ts or files/edit.ts, and files/edit is fine.',
      'files/read({ path, lines: "1-2" })',
      'command({ command: "files/read", params: { nope: 1 } })',
      'command("saveDoc")',
      'command({ command: "other", appId: "lab" })',
      'query("missing") and query("project") and query("__console")',
    ].join('\n');
    eq(
      checkDocMentions([{ path: 'd.md', text }], protocol).map((m) => [m.line, m.mention]),
      [
        [1, 'files/rename'],
        [3, 'files/read lines'],
        [4, 'files/read nope'],
        [5, 'saveDoc'],
        [7, 'missing'],
      ],
    );
  },

  'a flat protocol checks calls without any group pattern'() {
    eq(
      checkDocMentions([{ path: 'd.md', text: 'see build/x and command("play")' }], {
        commands: { play: {} },
      }),
      [],
    );
  },
});

export const libSuites: Suite[] = [
  paths,
  projectPaths,
  scaffold,
  diagnosticsSuite,
  edits,
  removedText,
  diff,
  compileStatus,
  appManifest,
  identifier,
  references,
  sourceScan,
  formatWithin,
  previewShape,
  audioAnalysis,
  testReport,
  cloneSummary,
  totals,
  appSource,
  permissionUses,
  storagePolling,
  assetImport,
  grepPaging,
  callers,
  previewDecoding,
  treeDiff,
  storageReach,
  protocolReport,
];
