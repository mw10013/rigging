---
name: verify-rigging
description: Drive the real `rigging` CLI (`@mw10013/rigging`) from this checkout's source or its packed tarball, in scratch git repos and scratch apps, and capture proof that a feature works the way a user sees it. Covers `worktree`, `server`, `refs`, the packed package in an app (test presets, lint), and the Cloudflare groups (`local`, `stage`, `logs`). Use after changing anything under src/, before a release, or when a command misbehaves and you need to see what it really does.
---

# Verify rigging

rigging's surface is one CLI, `rigging`, with six groups: `server`, `local`, `stage`, `logs`, `refs` and `worktree` (`src/bin/rigging.ts`). The library exports (test presets, lint, `server-endpoint`) are a second surface, used by an app that installs the package. This skill drives the CLI the way a user runs it and keeps the evidence. The feature map in [features/README.md](features/README.md) holds one recipe per feature. Read the index, then the feature's file.

The formal skill, `verify-server-start`, model-checks what `server start` reports. This one runs the real thing.

## Variables

Shell state does not carry between agent tool calls. Start every call with this block, with `STAMP` fixed once per verification run (`date -u +%Y%m%dT%H%M%SZ`):

```sh
C=<absolute path of this checkout>
RUN=$C/.test-results/verify-rigging/<STAMP>
RIG="vpx $C/src/bin/rigging.ts"
```

`$RUN/scratch/` holds everything the run creates (repos, apps, worktrees, tarballs). `$RUN/evidence/<feature>/` holds the proof. `.test-results/` is ignored, and `rigging worktree remove` deletes it with the worktree.

## Launch

rigging is a short-lived CLI, so there is no app to keep up. Launch means the checkout can run its own source:

```sh
cd $C && vp install                     # rigging worktree new and init already did this
mkdir -p $RUN/scratch $RUN/evidence
```

Run the CLI from source as `$RIG <group> ...`, from inside the scratch directory the recipe names. `vpx` runs the TypeScript directly, and `server start` relaunches its runner through the same path, so the source run covers the detached runner too.

To run what users install instead, pack the tarball and run it the way `rigging worktree` is documented (`scripts/smoke.ts` does the same):

```sh
cd $C && vp run build > $RUN/evidence/build.log 2>&1
npm pack $C/dist --pack-destination $RUN/scratch    # an absolute path: `npm pack dist` packs the npm package named "dist"
vp dlx -s --package file:$RUN/scratch/mw10013-rigging-<version>.tgz rigging <group> ...
```

## Doctor

Run this first, and again whenever a step surprises you. Each line must hold before you drive.

```sh
git -C $C rev-parse --short HEAD && git -C $C status --short   # the build under test
cd $RUN/scratch && $RIG; echo "exit=$?"                          # usage lists the six groups, exit=0
command -v git node ps lsof                                      # server needs ps and lsof
find $C/.test-results/verify-rigging -path '*/.rigging/servers/*/record.json'
```

The last line must print nothing. A `record.json` is a server an earlier run left. Stop it from its app directory with `$RIG server stop <name>` before you start. Never drive a server you did not start.

## Drive

Every recipe works in `$RUN/scratch`, never in a real project:

- **A scratch app** is a folder with `{"name":"verify-app","private":true}` as its `package.json`. rigging's app root is the nearest `package.json`, so its servers live in `<app>/.rigging/servers/`.
- **A scratch repository** is a clone of a local bare `origin.git` with `origin/HEAD` set, so `worktree` sees a default branch without the network. Set `WT_ROOT=$RUN/scratch/worktrees` so worktrees land in scratch, not `~/.t3/worktrees`.
- **A fixture app** is a copy of `fixtures/local`. `vp run smoke` makes one from the packed tarball.

Each feature file gives the exact commands and the result each must show.

## Evidence

Record each step as its command, stdout, stderr and exit code, one file each, numbered in order. Define `step` in each call that records, after the variables block:

```sh
E=$RUN/evidence/<feature>; mkdir -p $E
step() { local name=$1; shift; echo "\$ (cd $PWD) $*" > $E/$name.cmd; "$@" > $E/$name.out 2> $E/$name.err; echo $? > $E/$name.exit; echo "== $name exit=$(cat $E/$name.exit)"; cat $E/$name.out $E/$name.err; }
step 07-remove $RIG worktree remove
{ ls -d $W; git branch --list verify-drive; } > $E/07-remove.view 2>&1   # the second view
```

Prefix an environment change with `env`: `step 08-port env RIGGING_ENDPOINT=$A/endpoint.json $RIG server port`.

Proof standards:

- Drive the user path: the CLI with real arguments, never the Effect functions or test helpers behind it.
- Capture the action and the state after it. A command's JSON is a claim. Check it with a second view: `git worktree list`, `ls`, `ps -p <pid>`, `curl` on the port, the run log.
- Check side effects. A worktree adds a directory, a branch and links. A server writes `.rigging/servers/<name>/`. A stop ends the processes. A remove deletes the branch.
- Copy each server's run log (`.rigging/servers/<name>/runs/*.log`) into the evidence before cleanup. The log lives in scratch, and cleanup deletes scratch.
- Record which build ran: the commit from Doctor, and `source` or the tarball's file name.
- A feature you could not reach is reported with the command you tried and the missing prerequisite, never as passed through another path.

## Cleanup

Stop what you started, then delete scratch and keep the evidence:

```sh
for app in $(find $RUN/scratch -path '*/.rigging/servers/*/record.json' | sed 's|/.rigging/servers/.*||' | sort -u); do
  for name in $(ls $app/.rigging/servers); do (cd $app && $RIG server stop $name); done
done
find $RUN/scratch -path '*/.rigging/servers/*/record.json'   # prints nothing
rm -rf $RUN/scratch
ls -R $RUN/evidence                                          # the proof is still here
```

Stop servers by name with `rigging server stop`, or a process you spawned by its pid. Never kill by process name. A worktree under `$RUN/scratch/worktrees` goes with `rm -rf`, since its repository goes too.

## Helpers

None. Every drive is the CLI plus `git`, `curl` and `ps`. A helper earns its place when a drive needs something the shell cannot do cleanly; write it as an Effect program like `scripts/` (`NodeServices.layer`, `NodeRuntime.runMain`, `scripts/process.ts`), run it with `vpx`, and show its invocation here.

## Maintenance

Keep the map honest as rigging changes: a new command or flag gets a sub-feature and a recipe line, a removed one leaves the map. Run `/pstack:maintain-verification-skill` for the loop.
