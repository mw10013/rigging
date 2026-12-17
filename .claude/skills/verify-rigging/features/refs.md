# Dependency source refs

`rigging refs` gives the source of a project's dependencies and shared tools at the exact version the project uses. `path` prints one absolute path on stdout, downloading the source from GitHub first if the cache lacks it. `list` prints every ref, its version, its origin and its path or `not downloaded`, and downloads nothing.

## Sub-features

- `refs-list` lists the lock's direct dependencies, bundled versions and global refs, offline.
- `refs-path-direct` resolves a direct dependency from `pnpm-lock.yaml` and prints its source folder.
- `refs-path-scoped` resolves a scoped package by the name after the slash (`platform-node`).
- `refs-path-bundled` resolves a name a direct dependency bundles (`vite`, `rolldown`) and notes it on stderr.
- `refs-path-global` resolves a row of the global table (`cloudflare-docs`).
- `refs-path-missing` fails with `no ref named <name>` and lists the names.
- `refs-project` reads another project with `-p <dir>`.

## How to get to it (user POV)

- `vp exec rigging refs path <name>` and `vp exec rigging refs list` from any folder of a project.
- From this checkout: `$RIG refs ...`, with `-p <dir>` for another project.

## Driving it with the rigging CLI

Preconditions:

- Doctor passes. `E=$RUN/evidence/refs`.
- `export XDG_CACHE_HOME=$RUN/scratch/cache` on every command, so downloads land in scratch and not in the user's shared cache.
- Network to GitHub for any `path` drive. `list` needs none.

- **List.** From `$C`, run `$RIG refs list`. Exit 0. Rows for `effect 4.2.1 lock`, `vite 8.4.2 bundled in @voidzero-dev/vite-plus-core@...` and the global refs, all `not downloaded` with the scratch cache. Second view: `ls $XDG_CACHE_HOME/rigging` does not exist. (`vpx` keeps its own `vite-plus` folder there.)
- **Direct path.** Run `$RIG refs path effect`. Exit 0, stdout is one line, `$XDG_CACHE_HOME/rigging/refs/v1/Effect-TS/effect@<commit>/packages/effect`, and stderr names other versions in the lock (`also in lock: 4.1.4 (via ...)`). Second view: `ls <path>/package.json` exists and its `version` is `4.2.1`.
- **Scoped name.** Run `$RIG refs path platform-node`. Exit 0, a path under the same `Effect-TS/effect@<commit>` copy, since packages released together share one copy.
- **Listed after download.** Run `$RIG refs list` again. `effect` and `@effect/platform-node` now show their paths.
- **Missing.** Run `$RIG refs path no-such-ref`. Exit 1, stderr `no ref named no-such-ref` and the available names.
- **Other project.** From `$RUN/scratch`, run `$RIG refs list -p $C/fixtures/local`. It lists the fixture's own lock entries (`effect 4.1.4`).

## Gotchas

- Without `XDG_CACHE_HOME`, `path` writes to `~/.cache/rigging/refs/v1`, which every project on the machine shares. A cached copy also hides a broken download.
- `path` on the Effect monorepo downloads the whole repository at that tag. Expect a large download on a cold cache.
- `path` needs `git` and `tar`. A tool ref (`t3code`, `hledger`) needs its tool on `PATH` and fails without it.
- A branch ref (`cloudflare-docs`) checks GitHub at most once a day, so a second `path` the same day proves nothing about the network path.
