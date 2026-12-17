# rigging verification map

This directory is the maintained source for verifying what a user of `@mw10013/rigging` sees. Read the index, then use the feature's file as the recipe. [SKILL.md](../SKILL.md) defines `C`, `RUN`, `RIG`, Launch, Doctor, Evidence and Cleanup.

## Baseline preconditions

- The checkout under test has run `vp install`, and Doctor passes.
- `RUN=$C/.test-results/verify-rigging/<STAMP>` exists with `scratch/` and `evidence/`.
- No server recorded under `$C/.test-results/verify-rigging` is running.
- `node`, `git`, `ps`, `lsof` and `curl` are on `PATH`.
- Drive only scratch repositories and scratch apps under `$RUN/scratch`. Never run a mutating command in a real project or in `$C` itself.

## Driving conventions

- Run the CLI from source as `$RIG <group> ...` unless the recipe says tarball. Name which one in the evidence.
- Run each command from the directory the recipe names. rigging finds the app root and the repository from the working directory.
- Commands that print JSON print one document on stdout and human lines on stderr. Assert on stdout's JSON and keep stderr.
- Exit codes are part of the contract: `server status` exits 3 when not running, `worktree` exits 1 on a typed failure and 2 on a usage error.
- Set `WT_ROOT=$RUN/scratch/worktrees` on every `worktree` command.
- Kill nothing by name. Stop a server with `$RIG server stop <name>` from its app directory.

## Proof and skip reporting

- Record each step as `.cmd`, `.out`, `.err` and `.exit` files in `$RUN/evidence/<feature>/`.
- Follow each claim with a second view: `git`, `ls`, `ps -p`, `curl`, or the run log.
- Copy run logs into the evidence before cleanup.
- Record the commit and whether the run used source or the tarball.
- Report an unreachable feature with the command tried and the missing prerequisite. Do not report it as verified through another path.

## Feature entry contract

Each feature file starts with an H1 title and one paragraph describing what the user sees. Then exactly four H2 sections, in order:

1. `Sub-features`: short IDs, one line each.
2. `How to get to it (user POV)`: every user entry point.
3. `Driving it with the rigging CLI`: `Preconditions:`, then labeled bullets that pair a user action with its exact command and the observable result.
4. `Gotchas`: traps that waste or invalidate a run.

## Features

| Feature                                       | On a laptop | Needs                                                                          |
| --------------------------------------------- | ----------- | ------------------------------------------------------------------------------ |
| [Task worktrees](./worktree.md)               | yes         | git, a scratch repo with a bare origin                                         |
| [Dev servers](./server.md)                    | yes         | node, ps, lsof, a scratch app                                                  |
| [Dependency source refs](./refs.md)           | yes         | network to GitHub for `path` on an uncached ref                                |
| [The packed package in an app](./package.md)  | yes         | `vp run build`, `npm pack`, a Chromium download for the browser and e2e suites |
| [Cloudflare stages and logs](./cloudflare.md) | partly      | Cloudflare credentials, a GitHub repository, a deployed stage                  |
