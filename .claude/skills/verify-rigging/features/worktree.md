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
- From this checkout: `step ... -- rigging worktree <command>`, from source or, after `doctor.ts --new --tarball`, from the tarball.

## Driving it with the rigging CLI

`step` below is `vpx .claude/skills/verify-rigging/scripts/step.ts`, run from the checkout's root. The worktree is `worktrees/repo/verify-drive` under scratch. Commits pass a scratch identity with `git -c`.

Preconditions:

- Doctor passes on the current run. Every step already runs with `WT_ROOT=$RUN/scratch/worktrees` and the failing `gh` first on `PATH`.
- The scratch repository exists. Make it once:
  - `step worktree/00-origin -- git init -q --bare --initial-branch=main origin.git`
  - `step worktree/01-clone -- git -c init.defaultBranch=main clone -q origin.git repo`
  - `step worktree/02-gitignore -- cp {fixtures}/repo/gitignore {scratch}/repo/.gitignore`
  - `step worktree/03-add --in repo -- git add .gitignore`
  - `step worktree/04-commit --in repo -- git -c user.name=verify -c user.email=verify@localhost commit -qm init`
  - `step worktree/05-push --in repo -- git push -q origin HEAD:main`
  - `step worktree/06-set-head --in repo -- git remote set-head origin main`
  - `step worktree/07-env -- cp {fixtures}/repo/env {scratch}/repo/.env`

- **New worktree.** `step worktree/10-new --in repo -- rigging worktree new verify drive`. Exit 0. stdout has `path` = `$RUN/scratch/worktrees/repo/verify-drive`, `branch` = `verify-drive`, `base` = `origin/main`, `steps` = `["git worktree add", "share"]`. stderr says `linked .env to the main checkout's`. Second views: `step worktree/11-git-list --in repo -- git worktree list` shows the path on `[verify-drive]`, and `step worktree/12-readlink --in worktrees/repo/verify-drive -- readlink .env` prints `$RUN/scratch/repo/.env`.
- **Taken name.** `step worktree/13-taken --in repo -- rigging worktree new verify drive --exact`. Exit 1, stdout `error._tag` = `NameTakenError`. Without `--exact` the name would be `verify-drive-2`.
- **List.** `step worktree/14-list --in repo -- rigging worktree list --json`. Two entries: the repo with `main: true`, the worktree with `branch: "verify-drive"`. Both `dirty: false`.
- **Init.** `step worktree/15-env-local -- cp {fixtures}/repo/env {scratch}/repo/.env.local`, then `step worktree/16-init --in worktrees/repo/verify-drive -- rigging worktree init`. Exit 0, stderr says `linked .env.local`. `step worktree/17-readlink --in worktrees/repo/verify-drive -- readlink .env.local` prints the main checkout's.
- **Main refused.** `step worktree/18-main-refused --in repo -- rigging worktree cleanup .`. Exit 1, `error._tag` = `MainCheckoutError`.
- **Start a server in the worktree.** `step worktree/19-app -- cp -R {fixtures}/app {scratch}/worktrees/repo/verify-drive/app`, `step worktree/20-add --in worktrees/repo/verify-drive -- git add app`, `step worktree/21-commit --in worktrees/repo/verify-drive -- git -c user.name=verify -c user.email=verify@localhost commit -qm app`, then `step worktree/22-start --in worktrees/repo/verify-drive/app -- rigging server start dev -- node serve.ts`. Note its `pid` and `group`.
- **Remove refused.** `step worktree/23-remove-refused --in worktrees/repo/verify-drive -- rigging worktree remove`. Exit 1, `error._tag` = `UnlandedWorkError`, `commits: 1`. The branch is ahead, so `remove` asked `gh pr list` for a merged pull request. The skill's `gh` refused it, and `$RUN/evidence/gh-calls.log` gains a line `gh pr list --head verify-drive --state merged ...`, run from `repo`, the main checkout. Second view: `step worktree/24-ps -- ps -p <pid>` still lists the server, and the worktree and its branch are untouched.
- **Cleanup.** `step worktree/25-cleanup --in worktrees/repo/verify-drive -- rigging worktree cleanup`. Exit 0, `steps` = `["rigging server stop dev in app"]`. Second views: `step worktree/26-ps -- ps -p <pid>,<group>` lists neither, `step worktree/27-status --in worktrees/repo/verify-drive/app -- rigging server status dev` exits 3 with `state: "stopped"`, and the worktree still exists.
- **Keep the run log.** `remove` deletes the worktree and its logs, so copy them first: `step worktree/28-log --in worktrees/repo/verify-drive/app -- cp -R .rigging/servers/dev/runs {evidence}/dev-runs`.
- **Land and remove.** `step worktree/29-land --in worktrees/repo/verify-drive -- git push -q origin HEAD:main`, then `step worktree/30-remove --in worktrees/repo/verify-drive -- rigging worktree remove`. Exit 0, `landed` = `no commits beyond origin/main`, `steps` end with `git worktree remove` and `git branch -D`. Second views: `step worktree/31-gone -- ls worktrees/repo` lists nothing, `step worktree/32-branch --in repo -- git branch --list verify-drive` prints nothing, and `step worktree/33-list --in repo -- rigging worktree list --json` lists only the main checkout.

## Gotchas

- Without `WT_ROOT`, worktrees land in `~/.t3/worktrees/<repo>/`, beside the user's real ones. `step` sets it; a command run outside `step` does not.
- A repository that does not ignore `.env` gets an untracked `.env` link in every worktree. `list` then shows it `dirty`, and `remove` refuses with `UncommittedChangesError`. The scratch repository ignores `.env*` for this reason.
- `new` runs `vp install --frozen-lockfile` when the worktree has a root `package.json`. Keep the scratch repository's `package.json` in a subfolder, as `app/` here, or the drive spends a minute installing.
- `remove` calls `gh pr list` when the branch is ahead of the base (`src/core/worktree/git.ts`, `mergedPullRequest`), and treats a failure as no merged PR. A real `gh` would reach GitHub with the user's login, so every step puts the skill's `bin/gh` first on `PATH`; it refuses and logs the call to `$RUN/evidence/gh-calls.log`. A squash-merge drive needs a real GitHub repository and is out of scope. This map lands by pushing to `main` instead.
- A scratch repository under the checkout's `.test-results` is its own repository. `git` there never sees the checkout, but give every `git` step `--in repo` or `--in worktrees/repo/verify-drive`. Without `--in` it runs in scratch, a repository of its own that the recipe never meant to touch.
- `.rigging/` ignores itself, so a server's files never make the worktree dirty.
