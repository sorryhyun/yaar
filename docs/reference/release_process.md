# Release Process, CI Tiers, and Branch Protection

**Source:** `.github/workflows/checks.yml`, `.github/workflows/ci.yml`, `.github/workflows/release.yml`, `.github/workflows/release-draft-check.yml`, `.github/workflows/build-exe.yml`, `scripts/build/smoke-exe.ts`, `scripts/release/`, `packages/server/src/config/env.ts`

How a change travels from `dev` to a published release, and which checks guard each step.

## Branches

`dev` is where work lands; `main` is the stable, default branch and only receives merges from `dev`. Releases are cut by publishing a GitHub draft release targeting `main`. PRs go against `dev` unless promoting a release.

## CI (`.github/workflows/ci.yml` → `checks.yml`)

`ci.yml` is a thin caller for `.github/workflows/checks.yml` — install → build shared + compiler →
typecheck → test → check:docs → check:openapi. Runs on push/PR to `dev` and `main`.

**`checks.yml` is the one definition of "is this tree good?"**, shared by CI and release so they
cannot drift. Its `full` input adds lint, format:check, and check:apps. Three tiers, escalating:

- `dev` gets the baseline (fast inner loop).
- Anything touching `main` gets `full` (it is the clone target).
- A release gets `full` plus the version-vs-tag assertion and the artifact smoke test.

A check that should guard every push goes in the baseline; one that need only hold at promotion or
ship time goes behind `full`.

## Branch protection

Enforced by repo rulesets, not files — inspect with `gh api repos/sorryhyun/yaar/rulesets`:

- `main` and `dev` both block deletion and force-push.
- `refs/tags/v*` blocks deletion and force-update, so a botched release is retried with a new
  patch version rather than by moving a tag.
- `main` additionally requires the `ci / check` status. The reusable-workflow name is
  `<caller job> / <called job>`, so that string is `ci.yml`'s job id (`ci`) followed by
  `checks.yml`'s (`check`) — renaming *either* silently detaches the rule.

Nothing bypasses these; the Actions bot *cannot* be given a bypass on a user-owned repo, which is
what shaped the release flow below. A fast-forward `dev` → `main` push is still allowed: the commit
already carries a green `ci / check` from its `dev` run. Note that push satisfies the rule with the
**baseline** tier — only a PR into `main` runs `full` *before* the branch moves.

## Cutting a release

`bun run release:prepare <version>` stamps the version on `dev` (a bump cannot be committed straight to `main`, which requires a status a `GITHUB_TOKEN` push never produces), the bump is promoted to `main` like any other change, then a draft release targeting `main` is published.

- `release-draft-check.yml` warns while the release is still a draft if the target commit's version
  disagrees with the tag.
- On publish, `release.yml`'s `resolve` pins the tag's SHA and re-asserts the version → `verify`
  runs `checks.yml` with `full: true` against that SHA (a draft may target any branch or SHA, so
  the released commit is not necessarily ruleset-gated) → `exe` builds each executable on
  its own platform and boots it (`build-exe.yml`, below) → `release` packages the apps, signs the
  Windows exe, boots the Linux x64 one on the packaged apps (`scripts/build/smoke-exe.ts`), then
  publishes a `SHA256SUMS` manifest alongside them.
- Alongside them, `android` builds the Android host APK (`hosts/android/`) as `yaar-android.apk`,
  signed with the release key. Its version is `package.json`'s (`versionCode` = major·10⁶ +
  minor·10³ + patch, which `install.sh` recomputes from the tag). The key lives in four secrets:
  `ANDROID_KEYSTORE_BASE64` (the `.jks`, base64), `ANDROID_KEYSTORE_PASSWORD`,
  `ANDROID_KEY_ALIAS`, `ANDROID_KEY_PASSWORD`. Without the first, the release ships no APK and
  says so in a warning. Once an APK has shipped, the key can never change: Android refuses an
  update signed by another, so every install would have to be removed first.

## The `SHA256SUMS` manifest

The manifest is generated after every artifact exists, so it can never describe files the release
did not ship. `install.sh`/`install.ps1` verify against it, hard-failing on a mismatch and
warning-but-continuing when it is absent (releases predating it, and `VERSION=` pins at those
tags). It rides the same HTTPS channel as the artifacts, so it is integrity, not provenance —
signing is a separate, later step. The installers are deliberately excluded from it: a user who
pipes one to a shell has already trusted that URL.

## Version at runtime

`YAAR_VERSION` (`packages/server/src/config/env.ts`), served by `GET /api/version` with
`bundled`/`platform`/`arch`. Two sources, one per build shape — the `__YAAR_VERSION` compile-time
define for the exe (which has no `package.json` beside it, since `PROJECT_ROOT` there is wherever
the binary was dropped), and `package.json` at `PROJECT_ROOT` under `bun run`.
`scripts/release/set-version.ts` stamps that file and `scripts/build/exe-bundle.js` reads it for
the define, so the two agree by construction; `0.0.0-unknown` means neither answered. The route is
on `PUBLIC_ENDPOINTS` (the iframe allowlist) with no permission check, so an app can read the
version without declaring anything in its `app.json`.

## Bun version

CI/release pin the version in `.bun-version` (via setup-bun's `bun-version-file`). `engines.bun`
states the supported *floor*; the two are intentionally different numbers — the floor may lag the
version CI builds with, and usually does.

The floor comes from the exe's bytecode build (`exe-bundle.js` without `--aot`), which cross-compiles
and needs Bun >= 1.4.1 for that. A later bump to `.bun-version` alone need not move the floor.

### Ahead-of-time builds (`--aot`)

A release ships executables built with `exe-bundle.js --aot`, which compiles the server to machine
code instead of bytecode. On Linux x64 with Bun 1.5.0, against a bytecode build from the same Bun:
boot to `/health` 139 → 64 ms, RSS after boot 101 → 81 MB, binary 278 → 286 MB, build 5 → 17 s. One
Claude turn through the browser worked on both. Sustained load was not measured.

- It cannot cross-compile, so each target is built on a runner of its own platform.
- It needs Bun >= 1.5.0. The script checks, because an older Bun ignores the flag instead of
  refusing it.
- The executable has no JIT: code made at run time (`new Function`, which zod 4 uses for object
  schemas) is interpreted, and slower than under bytecode.
- Bun marks `--aot` experimental. To go back, drop `--aot` from `build-exe.yml`; nothing else
  depends on it.

`.github/workflows/build-exe.yml` is the one definition of that build. `release.yml` calls it, and
it also runs by itself on pushes to `main`, on PRs that touch the exe build or `.bun-version`, and
by hand, so that a platform that does not boot is known before a tag exists. For macOS and Windows
it also boots a signed copy, since signing happens after the build. It is not a required check, and
cannot cover an agent turn, since a runner has no provider CLI.
