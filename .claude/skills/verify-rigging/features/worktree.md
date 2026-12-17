# Task worktrees

`rigging worktree` makes a Git worktree and branch for a task from origin's default branch, links the main checkout's untracked `.env` files into it, installs packages when the package files changed, stops its servers on cleanup, and removes it only once its work has landed. Every command but a plain `list` prints one `{ "worktree": 1, ... }` JSON document on stdout.

## Sub-features

- `wt-new` makes `<WT_ROOT>/<repo>/<name>` on a new branch named from the words, from `origin/HEAD`.
- `wt-new-taken` adds `-2` when the name is taken, and `--exact` fails with `NameTakenError` instead.
- `wt-share` links each untracked `.env` and `.env.<suffix>` to the main checkout's.
- `wt-init` links `.env` files added to the main checkout since, in an existing worktree.
- `wt-list` prints a table, or JSON with `--json`, with `main` and `dirty` per worktree.
- `wt-cleanup` stops the servers recorded anywhere in the worktree and keeps the worktree.
- `wt-remove-refused` refuses a branch with commits not on the base (`UnlandedWorkError`, exit 1) and uncommitted changes (`UncommittedChangesError`).
- `wt-remove` stops servers, removes the worktree and deletes its branch once the work is on the base or in a merged pull request.
- `wt-main-refused` refuses `init`, `cleanup` and `remove` on the main checkout (`MainCheckoutError`).

## How to get to it (user POV)

- `vp dlx --config.minimum-release-age-exclude=@mw10013/rigging -s --package @mw10013/rigging@latest rigging worktree <command>` from any directory of any repository. This is the documented path and needs no rigging dependency.
- `vp exec rigging worktree <command>` in a project that depends on rigging.
- From this checkout: `$RIG worktree <command>`, or the tarball through `vp dlx -s --package file:<tgz> rigging worktree <command>`.

## Driving it with the rigging CLI

Preconditions:

- Doctor passes. `E=$RUN/evidence/worktree`.
- Every command below runs with `WT_ROOT=$RUN/scratch/worktrees` exported.
- The scratch repository exists. Make it once:

  ```sh
  cd $RUN/scratch && git init -q --bare --initial-branch=main origin.git && git clone -q origin.git repo
  cd repo && printf '.env\n.env.*\n' > .gitignore && git add .gitignore && git commit -qm init
  git push -q origin main && git remote set-head origin main
  echo SECRET=main > .env
  ```

- **New worktree.** From `$RUN/scratch/repo`, run `$RIG worktree new verify drive`. Exit 0. stdout has `path` = `$WT_ROOT/repo/verify-drive`, `branch` = `verify-drive`, `base` = `origin/main`, `steps` = `["git worktree add", "share"]`. stderr says `linked .env to the main checkout's`. Second view: `git worktree list` shows the path on `[verify-drive]`, and `readlink $W/.env` is `$RUN/scratch/repo/.env`.
- **Taken name.** Run `$RIG worktree new verify drive --exact`. Exit 1, stdout `error._tag` = `NameTakenError`. Without `--exact` the name would be `verify-drive-2`.
- **List.** Run `$RIG worktree list --json`. Two entries: the repo with `main: true`, the worktree with `branch: "verify-drive"`. Both `dirty: false`.
- **Init.** Add `echo X=1 > $RUN/scratch/repo/.env.local`, then from `$W` run `$RIG worktree init`. Exit 0, stderr says `linked .env.local`. `readlink $W/.env.local` points at the main checkout's.
- **Main refused.** From `$RUN/scratch/repo`, run `$RIG worktree cleanup .`. Exit 1, `error._tag` = `MainCheckoutError`.
- **Start a server in the worktree.** Make `$W/app` a scratch app with the server from [server.md](./server.md), commit it, and from `$W/app` run `$RIG server start dev -- node serve.mjs`. Record its `pid` and `group`.
- **Remove refused.** From `$W`, run `$RIG worktree remove`. Exit 1, `error._tag` = `UnlandedWorkError`, `commits: 1`. The worktree, the branch and the server are untouched (`ps -p <pid>` lists it).
- **Cleanup.** From `$W`, run `$RIG worktree cleanup`. Exit 0, `steps` = `["rigging server stop dev in app"]`. `ps -p <pid>,<group>` lists neither, `$W` still exists, and `$RIG server status dev` in `$W/app` exits 3 with `state: "stopped"`. Copy `$W/app/.rigging/servers/dev/runs/*.log` into `$E`.
- **Land and remove.** From `$W`, run `git push -q origin HEAD:main`, then `$RIG worktree remove`. Exit 0, `landed` = `no commits beyond origin/main`, `steps` end with `git worktree remove` and `git branch -D`. Second view: `ls $W` fails, `git -C $RUN/scratch/repo branch --list verify-drive` prints nothing, and `$RIG worktree list --json` lists only the main checkout.

`W=$RUN/scratch/worktrees/repo/verify-drive` throughout.

## Gotchas

- Without `WT_ROOT`, worktrees land in `~/.t3/worktrees/<repo>/`, beside the user's real ones.
- A repository that does not ignore `.env` gets an untracked `.env` link in every worktree. `list` then shows it `dirty`, and `remove` refuses with `UncommittedChangesError`. The scratch repository ignores `.env*` for this reason.
- `new` runs `vp install --frozen-lockfile` when the worktree has a root `package.json`. Keep the scratch repository's `package.json` in a subfolder, as `app/` here, or the drive spends a minute installing.
- `remove` calls `gh pr list` when the branch is ahead of the base. With a local `origin` it fails quietly and finds no merged PR, so a squash-merge drive needs a GitHub repository. This map lands by pushing to `main` instead.
- A scratch repository under `$C/.test-results` is its own repository. `git` there never sees `$C`, but run every command from the scratch path, not from `$C`.
- `.rigging/` ignores itself, so a server's files never make the worktree dirty.
