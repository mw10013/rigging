# Dependency source refs

`rigging refs` gives the source of a project's dependencies and shared tools at the exact version the project uses. `path` prints one absolute path on stdout, downloading the source from GitHub first if the cache lacks it. `list` prints every ref, its version, its origin and its path or `not downloaded`, and downloads nothing.

## Sub-features

- `refs-list` lists the lock's direct dependencies, bundled versions and global refs, offline.
- `refs-path-direct` resolves a direct dependency from `pnpm-lock.yaml` and prints its source folder.
- `refs-path-scoped` resolves a scoped package by the name after the slash (`platform-node`).
- `refs-path-bundled` resolves a name a direct dependency bundles (`vite`, `rolldown`) and notes it on stderr.
- `refs-path-repo` resolves a GitHub `<owner>/<repo>` at its default branch, in any case, to one copy; then its name alone resolves.
- `refs-path-missing` fails with `no ref named <name>`, lists GitHub repositories with that name, and downloads nothing.
- `refs-path-version` resolves `<name>@<version>` or `<name>@<dist-tag>` to that npm release instead of the lock's and notes both on stderr.
- `refs-path-tool` resolves a global tool (`blood`, `t3code`) at the version its command prints, or at `<name>@<version>`, installed or not.
- `refs-project` reads another project with `-p <dir>`.
- `refs-purge` deletes copies unused for 30 days and the index entries left without a copy; `--all` deletes the cache.
- `refs-forget` deletes a ref's cache entry and its copy; a forgotten repository's name misses afterward.
- `refs-package-json` resolves a repository at a tag that the project's `package.json` declares under `rigging.refs`, and lists it with the origin `package.json`.

## How to get to it (user POV)

- `vp exec rigging refs path <name>` and `vp exec rigging refs list` from any folder of a project.
- From this checkout: `step ... -- rigging refs ...`, with `-p <dir>` for another project.

## Driving it with the rigging CLI

Preconditions:

- Doctor passes on the current run. `step` sets `XDG_CACHE_HOME=$RUN/scratch/cache`, so downloads land in scratch and not in the user's shared cache.
- Network to GitHub for any `path` drive. `list` needs none.

- **List.** `step refs/01-list --in {checkout} -- rigging refs list`. Exit 0. Rows for `effect 4.2.1 lock`, `vite 8.4.2 bundled in @voidzero-dev/vite-plus-core@...` and the global refs, all `not downloaded` with the scratch cache. Second view: `step refs/02-cache -- ls cache/rigging` fails, since nothing downloaded. (`vpx` keeps its own `vite-plus` folder there.)
- **Direct path.** `step refs/03-path --in {checkout} -- rigging refs path effect`. Exit 0, stdout is one line, `$RUN/scratch/cache/rigging/refs/v1/Effect-TS/effect@<commit>/packages/effect`, and stderr names other versions in the lock (`also in lock: 4.1.4 (via ...)`). Second view: `step refs/04-manifest -- cat <path>/package.json` shows `"version": "4.2.1"`.
- **Scoped name.** `step refs/05-scoped --in {checkout} -- rigging refs path platform-node`. Exit 0, a path under the same `Effect-TS/effect@<commit>` copy, since packages released together share one copy.
- **Listed after download.** `step refs/06-list --in {checkout} -- rigging refs list`. `effect` and `@effect/platform-node` now show their paths.
- **Missing.** `step refs/07-missing --in {checkout} -- rigging refs path executor`. Exit 1, stderr `no ref named executor`, then `<owner>/<repo>  ★<stars>  <description>` lines that include `UsefulSoftwareCo/executor`, and the `rigging refs path <owner>/<repo>` hint. Second view: `step refs/07b-cache -- ls cache/rigging/refs/v1` shows no `UsefulSoftwareCo`.
- **Repository.** `step refs/09-slug --in {checkout} -- rigging refs path UsefulSoftwareCo/executor`, then `refs/10-case` with `usefulsoftwareco/EXECUTOR` and `refs/11-name` with `executor`. Each exits 0 and prints the same `.../UsefulSoftwareCo/executor@<commit>` path; `refs/11-name` runs no search. `refs/12-list` shows `UsefulSoftwareCo/executor  default branch  cached  <path>`.
- **Version.** `step refs/13-version --in {checkout} -- rigging refs path effect@latest`. Exit 0, stderr `effect <version> (latest; lock has 4.2.1)`, stdout one path under `Effect-TS/effect@<commit>`; with npm's latest past the lock, a different commit than `refs/03-path`. Second view: `step refs/14-manifest -- cat <path>/package.json` shows the version stderr named. `refs/15-exact` with `effect@<that version>` prints the same path.
- **Tool.** `step refs/16-tool --in {checkout} -- rigging refs path blood`, then `refs/17-tool-version` with `blood@0.0.21`. Each exits 0 and prints a path under `anomalyco/blood@<commit>`, the commit `git ls-remote --tags https://github.com/anomalyco/blood.git` gives for that version's tag; the second prints `blood 0.0.21` on stderr. `refs/18-tool-tag` with `blood@latest` exits 1, stderr `blood@latest is not an exact version`. Second view: after `refs/19-tool-forget` (`rigging refs forget blood@0.0.21`), `refs/20-tool-list` still shows `blood` at the installed version with its path.
- **Other project.** `step refs/08-project -- rigging refs list -p {checkout}/fixtures/local`. It lists the fixture's own lock entries (`effect 4.1.4`).

## Gotchas

- Outside `step`, without `XDG_CACHE_HOME`, `path` writes to `~/.cache/rigging/refs/v1`, which every project on the machine shares. A cached copy also hides a broken download.
- `path` on the Effect monorepo downloads the whole repository at that tag. Expect a large download on a cold cache.
- `path` needs `git` and `tar`. A tool ref (`blood`, `t3code`) needs its tool on `PATH` and fails without it; `<name>@<version>` does not.
- A repository ref checks GitHub at most once a day, so a second `path` the same day proves nothing about the network path.
- GitHub allows 10 unauthenticated searches a minute and 60 other API calls an hour; past that, a miss prints `GitHub search failed` with the available names.
