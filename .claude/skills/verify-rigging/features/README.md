# rigging verification map

This directory is the maintained source for verifying what a user of `@mw10013/rigging` sees. Read the index, then use the feature's file as the recipe. [SKILL.md](../SKILL.md) defines the run (`$RUN`), the helpers, Launch, Doctor, Evidence and Cleanup. In every recipe, `step` is `vpx .claude/skills/verify-rigging/scripts/step.ts`, run from the checkout's root.

## Baseline preconditions

- The checkout under test has run `vp install`, `doctor.ts --new` began the run, and Doctor passes. Doctor checks the tools, the build and servers earlier runs left.
- Drive only scratch repositories and scratch apps under `$RUN/scratch`. Never run a mutating command in a real project or in the checkout itself.

## Driving conventions

- Run every command through `step`, as `rigging <group> ...`. The run's build, source or tarball, decides which `rigging` runs, and `build.txt` names it.
- Give each step the `--in` the recipe names. rigging finds the app root and the repository from the working directory. Scratch is its own app and repository, so a missed `--in` stays in the run, but it acts on scratch, not on the recipe's app or repository.
- Commands that print JSON print one document on stdout and human lines on stderr. Assert on stdout's JSON and keep stderr. The exception is a failure Effect's CLI renders itself, such as `server port` without `RIGGING_ENDPOINT`: an `ERROR` block on stderr and nothing on stdout.
- Exit codes are part of the contract: `server status` exits 3 when not running, `worktree` exits 1 on a typed failure and 2 on a usage error.
- `step` sets `WT_ROOT`, `XDG_CACHE_HOME` and a failing `gh` for every command, so worktrees, downloads and GitHub calls stay in scratch.
- Kill nothing by name. Stop a server with `rigging server stop <name>` from its app directory, or let `cleanup.ts` do it.

## Proof and skip reporting

- `step` records each step as `.json`, `.out`, `.err` and `.exit` files in `$RUN/evidence/<feature>/`.
- Follow each claim with a second view: `git`, `ls`, `ps -p`, `curl`, or the run log.
- Cleanup copies the run logs left in scratch. Copy a log a drive deletes before the step that deletes it.
- Doctor records the commit and whether the run used source or the tarball in `$RUN/evidence/build.txt`.
- Report an unreachable feature with the command tried and the missing prerequisite. Do not report it as verified through another path.

## Feature entry contract

Each feature file starts with an H1 title and one paragraph describing what the user sees. Then exactly four H2 sections, in order:

1. `Sub-features`: short IDs, one line each.
2. `How to get to it (user POV)`: every user entry point.
3. `Driving it with the rigging CLI`: `Preconditions:`, then labeled bullets that pair a user action with its exact `step` and the observable result.
4. `Gotchas`: traps that waste or invalidate a run.

## Features

| Feature                                       | On a laptop | Needs                                                                          |
| --------------------------------------------- | ----------- | ------------------------------------------------------------------------------ |
| [Task worktrees](./worktree.md)               | yes         | git, a scratch repo with a bare origin                                         |
| [Dev servers](./server.md)                    | yes         | node, ps, lsof, a scratch app                                                  |
| [Dependency source refs](./refs.md)           | yes         | network to GitHub for `path` on an uncached ref                                |
| [The packed package in an app](./package.md)  | yes         | `vp run build`, `npm pack`, a Chromium download for the browser and e2e suites |
| [Cloudflare stages and logs](./cloudflare.md) | partly      | Cloudflare credentials, a GitHub repository, a deployed stage                  |
