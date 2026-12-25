---
name: verify-rigging
description: Drive the real `rigging` CLI (`@mw10013/rigging`) from this checkout's source or its packed tarball, in scratch git repos and scratch apps, and capture proof that a feature works the way a user sees it. Covers `worktree`, `server`, `refs`, the packed package in an app (test presets, lint), and the Cloudflare groups (`local`, `stage`, `logs`). Use after changing anything under src/, before a release, or when a command misbehaves and you need to see what it really does.
---

# Verify rigging

rigging's surface is one CLI, `rigging`, with seven groups: `server`, `browser`, `local`, `stage`, `logs`, `refs` and `worktree` (`src/bin/rigging.ts`). The library exports (test presets, lint, `server-endpoint`) are a second surface, used by an app that installs the package. This skill drives the CLI the way a user runs it and keeps the evidence. The feature map in [features/README.md](features/README.md) holds one recipe per feature. Read the index, then the feature's file.

The formal skill, `verify-server-start`, model-checks what `server start` reports. This one runs the real thing.

## The run

A verification run is one folder, `$RUN` = `.test-results/verify-rigging/<stamp>/` in the checkout. `doctor.ts --new` makes it and names it in `.test-results/verify-rigging/current`. `step.ts` and `cleanup.ts` read that file, so no call carries the run's path. The pointer is one per checkout, so two agents must never verify in the same checkout at once. Give each its own worktree.

- `$RUN/scratch/` holds everything the run creates: apps, repositories, worktrees, a tarball, a download cache. Doctor gives it its own `package.json` and `git init`s it, so rigging's app root and git's repository both stop at scratch. A step that forgets `--in` acts on scratch, never on the checkout, and cleanup still finds its servers.
- `$RUN/evidence/` holds the proof: `build.txt`, `doctor/`, one folder per feature, and `cleanup/`.
- `$RUN/run.json` holds the stamp, the commit and the build.

Run every helper from the checkout's root, as written below. Each is an Effect program run with `vpx`. Drive with them, never with shell functions, loops or heredocs. `.test-results/` is ignored, and `rigging worktree remove` deletes it with the worktree.

## Launch

rigging is a short-lived CLI, so there is no app to keep up. Launch means the checkout runs its own source, which `rigging worktree new` and `init` already installed (`vp install` otherwise). Begin a run:

```sh
vpx .claude/skills/verify-rigging/scripts/doctor.ts --new             # drive the source
vpx .claude/skills/verify-rigging/scripts/doctor.ts --new --tarball   # drive what users install
```

From source, a step's `rigging` runs `vpx <checkout>/src/bin/rigging.ts`, and `server start` relaunches its runner through the same path, so the source run covers the detached runner too. With `--tarball`, Doctor runs `vp run build` and `npm pack <checkout>/dist` into scratch, and a step's `rigging` runs `vp dlx -s --package file:<tgz> rigging`, as `scripts/smoke.ts` does.

## Doctor

Run `vpx .claude/skills/verify-rigging/scripts/doctor.ts` first, and again whenever a step surprises you. Without `--new` it checks the current run. It writes `$RUN/evidence/build.txt` (the commit, `source` or the tarball's name, and any uncommitted files) and `$RUN/evidence/doctor/doctor.txt`, prints each check, and exits 1 if one fails:

- HEAD is still the run's commit. If it moved, begin a new run.
- `rigging` prints usage with the seven groups and exits 0.
- Scratch is its own repository and app: `git rev-parse --show-toplevel` there prints scratch, and it holds a `package.json`.
- `ps`, `lsof` and `curl` are on `PATH`. `server` needs `ps` and `lsof`.
- `gh` inside a step is the skill's failing stand-in, `bin/gh`.
- No earlier run left a server recorded. If one did, stop it with `cleanup.ts --run <stamp>` before you drive. Never drive a server you did not start.

## Drive

Each drive is a sequence of steps. A step runs one command in scratch and records it:

```sh
vpx .claude/skills/verify-rigging/scripts/step.ts <feature>/<NN-name> [--in <dir>] [--env KEY=VALUE] -- <command> [args...]
```

- `--in` is the working directory, relative to `$RUN/scratch`. It defaults to scratch itself.
- A leading `rigging` runs the run's build, source or tarball.
- `{run}`, `{scratch}`, `{evidence}` (this feature's folder), `{fixtures}` (the skill's `fixtures/`) and `{checkout}` expand in the command, `--in` and `--env`. The expanded arguments reach the command with no shell between, so `node -e 'process.exit(3)'` reruns exactly from its `.json`.
- Every step runs with `WT_ROOT=$RUN/scratch/worktrees`, `XDG_CACHE_HOME=$RUN/scratch/cache` and the skill's `bin/` first on `PATH`. Worktrees and downloads land in scratch, and `gh` fails without touching the network or the user's GitHub login.
- The step prints `== <feature>/<NN-name> exit=<n>`, then stdout and stderr. It exits 0 whatever the command did, so read the recorded exit.

Every recipe works in `$RUN/scratch`, never in a real project:

- **A scratch app** is a copy of `fixtures/app`: a `package.json` and `serve.ts`, a server that publishes its port the way `serverEndpoint()` does for Vite. rigging's app root is the nearest `package.json`, so its servers live in `<app>/.rigging/servers/`.
- **A scratch repository** is a clone of a local bare `origin.git` with `origin/HEAD` set, so `worktree` sees a default branch without the network.
- **A fixture app** is a copy of `fixtures/local`. `vp run smoke` makes one from the packed tarball.

Each feature file gives the exact steps and the result each must show.

## Evidence

A step writes four files in `$RUN/evidence/<feature>/`: `<NN-name>.json` (`argv` after placeholder expansion, `ran` with `rigging` swapped for the build, `cwd`, `env`), `.out`, `.err` and `.exit`. A second view is its own step: `git worktree list`, `ls`, `ps -p`, `curl`, `cat` of a log.

Proof standards:

- Drive the user path: the CLI with real arguments, never the Effect functions or test helpers behind it.
- Capture the action and the state after it. A command's JSON is a claim. Check it with a second view.
- Check side effects. A worktree adds a directory, a branch and links. A server writes `.rigging/servers/<name>/`. A stop ends the processes. A remove deletes the branch.
- Keep each server's run log. Cleanup copies every run log still in scratch. A drive that deletes one, as `worktree remove` does, copies it in a step first.
- `build.txt` records which build ran. Begin a new run if HEAD moves.
- A feature you could not reach is reported with the command you tried and the missing prerequisite, never as passed through another path.

## Cleanup

```sh
vpx .claude/skills/verify-rigging/scripts/cleanup.ts                  # the current run
vpx .claude/skills/verify-rigging/scripts/cleanup.ts --run <stamp>    # an earlier run Doctor names
```

It finds every `.rigging/servers/<name>/record.json` under `$RUN/scratch` and stops that server by name with `rigging server stop <name>` from its app, recording each stop in `$RUN/evidence/cleanup/`. It copies every run log in scratch into `$RUN/evidence/cleanup/logs/<app>/<name>/`, checks that no record is left, and deletes scratch. It never kills by process name. If a record is left, it fails and keeps scratch. Run it after every failed attempt too.

A process a drive spawned outside `rigging server` is stopped by its pid. A worktree under `$RUN/scratch/worktrees` goes with scratch, since its repository goes too.

## Helpers

`doctor.ts`, `step.ts` and `cleanup.ts` run as shown above, and `--help` prints their flags.

- `scripts/run.ts` holds the run's paths, build and environment, and the `record` the three share.
- `bin/gh` is the failing `gh` every step finds first on `PATH`.
- `fixtures/app` is the scratch app. `fixtures/repo` holds the scratch repository's `gitignore` and `env`.

They are written like `scripts/` (`NodeServices.layer`, `NodeRuntime.runMain`, `effect/cli`). `vp check` lints, formats and type-checks them, since `tsconfig.json` includes `.claude/skills/**/*.ts`.

## Maintenance

Keep the map honest as rigging changes: a new command or flag gets a sub-feature and a recipe line, a removed one leaves the map. Run `/pstack:maintain-verification-skill` for the loop.
