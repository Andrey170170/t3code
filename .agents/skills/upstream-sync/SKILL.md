---
name: upstream-sync
description: Bring upstream pingdotgg/t3code into this fork's dev_vm in three gated stages, a scout report, the merge, then a Forgejo release. Use when asked to sync, merge, or pull upstream changes.
---

# Sync upstream into dev_vm

Three stages. The scout ends at a report and an **approval gate**: the merge and
release start only after Andrei approves that report. Each stage's criterion
says when it is done.

The scratch worktree lives outside the repository (`~/t3-merge-scout`), so
the main checkout stays clean on `dev_vm` until the merge is approved. Keep it
off `/tmp`: that is a 12 GB tmpfs that shares this VM's RAM, and one install
fills it. Every
command names `dev_vm` rather than `HEAD`, since the skill may run from another
branch. Shell variables do not survive the approval gate, so recompute `U` and
`MB` when a later stage needs them.

The merge target `U` is upstream's latest published nightly, not the tip of
`upstream/main`. Upstream's stable channel ships the same commit, and it skips
the broken states main passes through between merges. Take the published
release, not the newest tag: a failed release run still leaves its tag.

## 1. Scout

```bash
git fetch upstream --tags && git fetch origin   # local dev_vm must equal origin/dev_vm
TAG=$(gh release list -R pingdotgg/t3code --exclude-drafts --json tagName,publishedAt \
  --jq '[.[] | select(.tagName | test("-nightly\\."))] | sort_by(.publishedAt) | last | .tagName')
U=$(git rev-parse "$TAG^{commit}")
MB=$(git merge-base dev_vm $U)
git worktree add --detach ~/t3-merge-scout dev_vm
cd ~/t3-merge-scout && git merge --no-ff --no-commit $U
```

Gather, in the scratch worktree:

- **What's new**: `git log --no-merges $MB..$U`, with commit types
  counted and every `feat`/`perf` read. Highlight changes that touch fork
  features, migrations, updating, or the mobile native build.
- **Conflicts**: resolve each one in the scratch tree, keeping the fork's intent
  on upstream's new structure. Use `resolving-merge-conflicts` for anything
  non-trivial.
- **Overlap**: files changed on both sides,
  `comm -12 <(git diff --name-only $MB dev_vm | sort) <(git diff --name-only $MB $U | sort)`.
  A clean textual merge can still break a fork feature, so read the upstream
  commits behind each overlapping file.
- **Redundant fork patches**: for each fork feature or fix
  (`git log --no-merges $U..dev_vm`), check whether upstream now does
  the same thing. If it does, propose dropping the fork's version.
- **Migration ledger**: list upstream's new migrations, and read the live ledger
  read-only:
  `sqlite3 "file:$HOME/.local/share/t3code/userdata/statev2.sqlite?mode=ro" "select * from effect_sql_migrations order by migration_id"`.
  Every recorded id must carry upstream's name. The fork never adds rows to this
  ledger; fork schema goes in its own table.
- **Build health**: install dependencies, then typecheck each package that
  holds a file from `git diff --name-only $MB dev_vm`, and lint those files.
  Upstream CI covers the rest. Then run these tests (see Gotchas): the fork's
  (`git diff --name-only $MB dev_vm -- '*.test.ts' '*.test.tsx'`), the tests for
  overlapping files, and every test upstream added or changed in a directory
  that holds a fork-changed file. New upstream tests there can assert behavior
  the fork deliberately changed.

Done when the report covers: what's new, every conflict and its resolution, each
adaptation that the typecheck, lint or tests forced, redundant fork patches, semantic
gaps found in the overlap (each with a recommendation: fix now or follow up),
the migration ledger, and typecheck, lint and test results. Present the report, then
stop and wait for approval.

## 2. Merge

1. Fetch again and recompute `U`. If a newer nightly was published, copy the resolved files out, stage
   everything, `git merge --abort`, and merge the new `U`. Restore a saved
   resolution only for a file that
   `git diff --name-only --no-renames <old U> $U` does not list
   (without `--no-renames`, a file upstream moved hides its old path, and the
   restore brings the deleted file back). Resolve the
   listed files again, since a copy would discard upstream's newer content.
   Then rerun typecheck, lint and tests.
2. Commit in the scratch worktree as
   `merge(upstream): integrate <Month D> updates with fork compatibility`. The
   body names each adaptation and why, with no list of upstream features.
3. The pre-commit hook formats staged files, so check that the result still
   differs from upstream only in fork files. This may list only upstream files
   that fork code moved into, each named in the commit body:
   `comm -23 <(git diff --name-only $U HEAD | sort) <(git diff --name-only $(git merge-base dev_vm $U) dev_vm | sort)`
   (run before the fast-forward, while `dev_vm` is still the pre-merge tip).
4. In the main checkout, `git merge --ff-only <merge commit>`, then
   `git push origin dev_vm`.

Done when `dev_vm` on origin is the verified merge commit.

## 3. Release

Follow [Forgejo package operations](../../../docs/operations/forgejo-packages.md),
but run its stages one at a time instead of `npm run release:forgejo`, which
starts Android straight after the WSL desktop build. Run every stage with
`PACKAGE_FOGEJO_TOKEN_FILE=$HOME/.config/local_packager/forgejo-token` (publishing
fails without it) and `TMPDIR` on disk in a plain directory (the build snapshot
and its install go to `$TMPDIR`; see Gotchas). The server build picks the Node
that `engines.node` pins from Volta's image itself; run the client stages with
that image's `bin` first on `PATH` and `~/.volta/bin` removed (an agent's `PATH`
starts with the running server's Node, which may not match the pin).

1. `scripts/t3code-server-release build --ref C --output DIR`, then
   `scripts/t3code-server-release publish DIR`. Read the version from
   `DIR/version`.
2. `scripts/t3code-desktop-release --version V --ref C`.
3. Before Android, confirm WSL is idle and the Windows host has room for this
   VM to grow to about 18 GB. A starved Android build freezes the VM. WSL's own
   `uptime` and `free` should show it idle, and the host's free memory should
   cover the VM's growth (18 GB minus `free -g` total here):
   `ssh wsl_worker '/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe -NoProfile -Command "(Get-CimInstance Win32_OperatingSystem).FreePhysicalMemory/1MB"'`.
   Then run `scripts/t3code-android-release --version V --ref C`, and keep an
   eye on swap here while it builds.
4. Download the published archive
   (`https://git.andrei-homelab.com/api/packages/git-god/generic/t3/vV/t3-V-linux-x64.tar.gz`)
   and compare its hash with `DIR/SHA256SUMS`.

Done when the report gives the version, the commit, the hash match, and each
client build's outcome. A failed client build is retried on its own, never by
releasing again. Releasing does not install anything or restart a service.

Finish with `git worktree remove --force ~/t3-merge-scout`.

## Gotchas

- The checkout is a `blob:none` partial clone of `origin`, and GitHub serves
  the fork no blobs that only upstream's history reaches, so the worktree
  checkout or merge fails with `not our ref` / `could not fetch ... from
  promisor remote`. The main checkout sets `remote.upstream.promisor true` and
  `remote.upstream.partialclonefilter blob:none` so git lazy-fetches them from
  upstream; restore those if a fresh clone lacks them.
- `scripts/setup-worktree.ts` needs `T3CODE_PROJECT_ROOT`, and Volta cannot
  find `vp` in a worktree that has no `node_modules` yet. Install with the main
  checkout's binary (pnpm 12 rejects `--yes`; `CI=true` keeps it from prompting):
  `T3CODE_PROJECT_ROOT=/home/menshikov/projects/t3code CI=true /home/menshikov/projects/t3code/node_modules/.bin/vp i`.
- Typecheck a package with `~/t3-merge-scout/node_modules/.bin/effect-tsgo tsrs --noEmit`
  run from its directory; lines matching `error TS` are the errors. Effect's
  rules run in the lint pass: from the scratch root,
  `PATH=$PWD/node_modules/.bin:$PATH effect-tsgo vp check <files>` checks
  format, lint, type errors and the Effect rules. Call it directly, since
  `vp run check` passes a file list on as one argument.
- Run tests from the scratch root with
  `PATH=$HOME/.volta/bin:$PATH ./node_modules/.bin/vp test run <files>`. Some
  tests use Node 26 APIs (`StatementSync.stat`) and fail on the agent's Node 24.
  Run the `apps/desktop` tests in their own pass: on a fresh install, parallel
  desktop tests race to unpack Electron and fail with `EEXIST`.
- Browser tests that fail with `Executable doesn't exist` need Playwright's
  browser: `node node_modules/.pnpm/playwright-core@*/node_modules/playwright-core/cli.js install chromium-headless-shell`
  from the scratch root. Playwright prunes browsers no live checkout registered,
  so removing the last scratch tree can drop it.
- Give `TMPDIR` a path with no dot-directory in it, such as `~/t3-scout-tmp`.
  Under `~/.cache`, Windows sidecar packing unpacks nothing, because its asar
  unpack globs skip dot segments, and 18 `scripts/build-desktop-artifact.test.ts`
  cases fail with `none were unpacked`.
- `git merge --abort` refuses while edits are unstaged. Stage them first.
- New upstream tests can assert upstream behavior that the fork deliberately
  changed (security headers, version comparison). Update the test to the fork's
  behavior, and name it in the merge commit body.
