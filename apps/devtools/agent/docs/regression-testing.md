---
name: regression-testing
description: Read before a refactor that must not change behavior, or when asked to test an app — preview/script's script format, baselines, and determinism.
audience: agent
---

## Regression testing with `preview/script`

Unit tests for functions are `test/run` (the `unit-testing` topic). `preview/script` is for
behaviour across commands: it runs a recorded sequence of protocol commands against the preview and diffs the results against a baseline **mechanically**, so the
comparison lands in the tool result and the next agent re-runs it with one call.

**The baseline is only an oracle when it was captured on a build you trust.** For a refactor
that is the pre-change build: capture first, then touch the code.

## Workflow

1. On the known-good build: `build/compile`, `preview/open` if no preview is up, write the script,
   then `preview/script` — with no baseline on disk, this run captures one.
2. Refactor. `build/compile`, which remounts the open preview (the runner refuses a stale one, so
   a compile with `refreshPreview: false` needs `preview/open` as well).
3. `preview/script` again — `pass: true`, or `failures` naming each row with expected/actual.
4. A failing group re-runs alone: `preview/script` with `groups: ["R7"]`.
5. After an **intended** behavior change, `update: true` rewrites the baseline and reports
   the delta by label — read it; every `changed` entry should be a change you meant to make.
   When only some rows were meant to move, `update: true` with `steps: ["label", ...]`
   rewrites just those rows and still compares the rest.
6. `build/deploy` reports a `testWarning` when the last run in this session failed, measured an
   older build, or predates an edit, or when `src/test/regression.json` exists and was never
   run. It warns and ships; re-run and redeploy if the warning is real.

A `preview/script` call runs every step sequentially, so its host wait must pass the sum of its
steps (the `timeouts` topic).

**A preview does not isolate a literal `shared/{name}/` path**, so a suite exercising an export
writes real files. Read `build/check`'s `previewEscapes` before a run, prefer `shared/self/` paths
in a script, and read `realStorageWrites` in the result (the `preview-debugging` topic).

## Script format

A JSON file in the project, `src/test/regression.json` by default, under `src/` so that it ships
(the `app-structure` topic). Scripts in this file carry `steps`, a list of step objects; the
`steps` param of `preview/script` is a different thing, a list of row labels to rewrite.

```json
{
  "baseline": "src/test/baseline.json",
  "round": 4,
  "steps": [
    { "resize": [900, 700] },
    { "command": "newMesh", "params": { "type": "box", "replace": true }, "group": "R2" },
    {
      "command": "meshInfo",
      "pick": ["verts", "tris"],
      "label": "box counts",
      "group": "R2"
    },
    { "state": "scene", "pick": ["meshes.length", "selected"], "label": "scene state" },
    { "eval": "document.querySelectorAll('.layer-row').length", "label": "layer rows" }
  ]
}
```

- `baseline` — where results live. Defaults to `baseline.json` next to the script.
- `round` — decimals kept on every recorded float (per-step `round` overrides). Geometry and
  layout numbers carry float noise; without rounding they fail runs for nothing.
- Each step carries exactly one of:
  - `"command"` + `params` — an app protocol command, like `preview/command`.
  - `"state"` — a key declared in `defineApp({ state })`, read whole, like `preview/query`.
    (`{ "type": "state", "key": "…" }` is accepted as the same thing.) A `command` row only
    proves the command answered; pair a mutation with the `state` read that should reflect it.
  - `"eval"` — a JS expression in the preview's global scope, like `preview/eval`. The
    fallback for what the other three cannot reach: rendered DOM, and fixture resets.
  - `"resize": [w, h]` — the preview window; setup only, never recorded.
- `label` — how the row is named in the baseline and in failures. Auto-labels embed the step
  index, so an explicit label keeps the baseline readable and survives step insertion better.
- `group` — steps sharing a group re-run together via the `groups` param. Make each group
  self-contained: build its own fixture first (`replace: true`-style), depend on nothing
  before it. Ungrouped steps are global setup and run in every filtered run.
- `pick` — dot-paths into the result (`"saved.verts"`, `"meshes.0.name"`, `"meshes.length"`);
  only these are recorded. `*` is every element of an array: `"meshes.*.name"` is the list of
  names, `"*.id"` the ids of a result that is itself an array. A path that resolves to nothing
  records `"<missing>"`, so a field that *disappears* fails the row instead of vanishing from
  the comparison; under `*`, an element lacking the field keeps its place as `"<missing>"`.
  `preview/query` and `preview/command` take the same `pick`.
- `record: false` — run the step, keep its result out of the baseline. **A step marked this
  way must succeed** (below).
- `timeoutMs` — per step, for a command that legitimately runs long.

## What a failing step does

A **recorded** step that throws records `{ "error": "…" }` as its value and the run continues
— "this now errors" is a comparable finding, and later groups are still worth measuring. When
the step also names `pick` paths, the error is recorded **alongside** them rather than instead
of them: the picks all read `"<missing>"` (the result had no such fields, because there was no
result) and an extra `error` field says why.

A step with `record: false` is **setup**, and its failure **aborts the run** with the step's
index, label and error: a failed fixture leaves every later row measuring state that was never
built, and those rows often still match the baseline. If a step's
failure is a legitimate thing to observe, drop `record: false` and let it be compared.

## Determinism

Every recorded value must depend on the code alone. The runner sorts keys and rounds floats;
the rest is the script's job:

- **Pin the harness.** Screen-space results (picking, box/lasso selection, layout reads)
  depend on window size and camera — make `resize` the first step and set the camera/view
  explicitly before any step that reads through it.
- **`pick` past the volatile.** Timestamps, ids, byte sizes, durations: project down to the
  fields that are functions of the input, or the baseline fails on every run.
- **Build fixtures in-script.** A step that constructs its own geometry/document cannot rot;
  an external file fixture can be deleted or edited out from under the baseline. If one is
  unavoidable, record enough of its identity (counts, not bytes) that drift is attributed to
  the fixture, not the code.
- **Network is not deterministic.** Keep fetch-dependent steps out of the baseline
  (`record: false`) or pick only what the app guarantees about the response.

## When the script itself changed

A `structureMismatch` result means the rows no longer line up with the baseline (steps added,
removed, relabeled) — nothing was value-compared, and `pass` is false. `added` and `removed`
name which rows, matched by label rather than by position, so an insertion in the middle reads
as one addition instead of shifting everything after it.

Verify current behavior on a build you trust, then re-run **the same call** with
`update: true`, which does not require alignment. It reports three lists:

- `changed` — a row present before and after whose value moved. Each one should be a behavior
  change you intended; this is the list to read.
- `added` / `removed` — steps the script gained or lost. Evidence about the script, not about
  the app.

A full `update: true` still requires a full run: it is refused together with `groups`,
because a partial run cannot stand in for the whole baseline. With `steps` it is not, since
only the named rows are replaced.

## Practical notes

- **Reset a DB-backed app between groups, and watch the filter.** `removeWhere` on
  `yaar://apps/self/db/{table}` **rejects an empty `filter`** rather than reading it as
  "everything" — write `{ "_id": { "$exists": true } }`.
- **Prefer a `state` row over an `eval` that reaches into internals.** A state key is the app's
  declared contract and survives a refactor; `document.querySelector` into a class name does
  not, and a rename then reads as a regression.
