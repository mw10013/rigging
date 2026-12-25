# rigging

`@mw10013/rigging` is the house toolkit for Effect, TypeScript and Vite+ projects. The `core`
layer serves any project. The `cloudflare` layer is optional and loads only where an app uses
it.

```sh
pnpm add -D @mw10013/rigging
```

Import a module by its layer, for example `import { app } from "@mw10013/rigging/core/app"`. A
module the package's `exports` does not list is internal.

## The `rigging` command

```sh
rigging server start <name> -- <command...>   # run a dev server in the background
rigging server status|stop|logs <name>        # logs [--run <id>] [-n N] [-f] [--wait <regex> [--since <iso>] [--timeout <s>]]
rigging server port                           # port=$(rigging server port)
rigging browser start|status                  # the shared headless agent Chrome on port 9333
rigging browser login [url]                   # reopen it with a window for the operator to sign in
rigging local start <dev|e2e> -- <command...> # Cloudflare: the server on this checkout's stage
rigging local destroy <dev|e2e>               # Cloudflare: stop the server, destroy the stage
rigging stage workflow                        # Cloudflare: write the GitHub Actions deploy workflow
rigging stage up|check|wait <stage>           # Cloudflare: GitHub Actions deploys staging and production
rigging stage reset|destroy <stage>           # Cloudflare: tear a deployed stage down
rigging logs show|follow <stage>              # Cloudflare: a deployed stage's Worker logs
rigging logs wait <time> --out <file>         # Cloudflare: until a running follow has logged up to the time
rigging refs path <name>                      # the source folder of a dependency or tool, at the version in use
rigging refs path <name>@<version>            # an npm package or a global tool at another version, before upgrading
rigging refs list                             # every ref, its version and whether it is cached
rigging refs purge                            # delete cached copies unused for 30 days
rigging refs forget <name>                    # delete what the cache holds for a ref
rigging worktree new|init|cleanup|remove|list # task worktrees of any Git repository
```

`rigging server` needs `ps` and `lsof` on `PATH` (macOS has both; on Linux, install `lsof`). Without one, `start` fails with `ToolMissingError` before it launches anything.

`rigging server` works on the nearest folder upward that holds a `package.json`, so each
checkout, and each app in a monorepo, has its own servers. The runner writes each run to its
own file, `.rigging/servers/<name>/runs/<startedAt>-<run>.log`. The file opens with the run's
start line and ends with its exit line, and every line carries a UTC timestamp. `status` prints
the file's path as `log`, and `logs` reads it. The folder keeps the last 20 runs, at most 100 MiB.
`logs -f` exits once the run's exit line prints. `logs --wait <regex>` prints the first line
written at or after `--since` (default: when it began) whose text after the stamp matches, and
exits 1 when `--timeout` (default 60 s) passes or the run ends first.

The start line names who ran `start`, as `launcher=<pid> (<program>)` and the agent session
variables in its environment (`T3CODE_THREAD_ID`, `CLAUDECODE`, `CLAUDE_CODE_SESSION_ID`,
`CODEX_THREAD_ID` and a few more), and `record.json` keeps the same as `launcher`. Only the
program is kept, since a command line can carry secrets, and a variable only when its value is
a single token, so no value can break the log line. `status` prints `state` as `running`,
`starting`, `degraded` (alchemy logged a failure), `orphaned` (the runner died and its command
lives), `killed` or `stopped`. `killed` is a run whose runner and command died without its exit
line, as SIGKILL, the OOM killer or a reboot leaves it; `diagnostic` names the runner's pid and
the run, `log` its file, and the next `start` prints the same before it launches.

A server picks its own port. The command writes `{"port": <n>, "url": "<optional>"}` to the
file that `$RIGGING_ENDPOINT` names. A Vite server does it with the `serverEndpoint()` plugin
from `core/server-endpoint`.

For checkout cleanup, run the Effect `stopAllServers(checkoutPath)` from
`@mw10013/rigging/core/server`. It stops recorded servers in the root and nested
apps, returning their app directories and names. The target needs no installed
dependencies. Discovery skips symlinks, `.git` and `node_modules`. Invalid records
or shutdown failures fail the operation so callers can retain the checkout.

`rigging local` runs this checkout's `dev` and `e2e` stages, named `<environment>-$USER`, so
`$USER` must be lowercase letters and digits. `start` is `rigging server start` with
`ALCHEMY_STAGE` and `SANDBOX_ENVIRONMENT` set in the command's environment, so `alchemy dev`
needs no `--stage`. `destroy` stops the server and runs `alchemy destroy --stage <stage> --yes`;
it succeeds when nothing is left to destroy, so it is safe to rerun. `test` stages belong to the
integ files, which deploy and destroy their own.

GitHub Actions deploys an app's `staging` and `production` stages. A push to `main` deploys
staging, and a push to `production` deploys production. `rigging stage workflow` writes the
workflow, `.github/workflows/rigging-deploy.yml`, which runs `rigging stage deploy <stage>` on
the push. Commit the file and push it to `main` and `production`. GitHub dispatches a workflow
only when `main` holds it.

An app whose repository holds files that never change its Worker lists them in its
`package.json`, in the glob syntax of GitHub's `paths-ignore`. A push that changes only those
files deploys neither stage:

```json
{ "rigging": { "deployPathsIgnore": ["main.journal", "years/**"] } }
```

A changed list applies once you rerun `workflow` and push the file. `check` reports a workflow
file that differs from the one `workflow` writes.

Each stage deploys from its own repository secret, `RIGGING_STAGING` or `RIGGING_PRODUCTION`. The
secret is a dotenv that holds `.env.<stage>`, `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`.
`rigging stage up <stage>` writes it from a laptop. It deploys the CI stack `<app>-ci`, which
rigging ships in `src/cloudflare/ci-stack.ts`, so an app holds no stack file for it. The CI stack
mints an account-owned API token, `rigging <app> <stage>`, with the permissions in
`DEPLOY_TOKEN_GRANTS`, and writes the secret. `up` then dispatches the workflow on the stage's
branch and follows the run. Every write converges, so a rerun is safe. `up production` writes
only with `--confirm production`, and `up --dry-run` plans the CI stack and prints what `up`
would do.

A Worker that talks to R2 over its S3 API, such as to presign uploads, needs S3 credentials, and
the deploy token cannot mint them: Cloudflare refuses a token that another token minted any
permission to manage tokens. So the CI stack mints them on `up`, from the laptop's credential.
The app declares a grant for each one under `rigging.s3Grants` in its `package.json`: the
variable, the access to the bucket's objects (`read`, `write` or `read-write`) and the bucket on
each stage.

```json
{
  "rigging": {
    "s3Grants": {
      "UPLOAD_PROBE_S3": {
        "access": "write",
        "buckets": { "staging": "biz-staging-upload-probe" }
      }
    }
  }
}
```

For each variable with a bucket on the stage, the CI stack mints an account-owned API token,
`rigging <app> <stage> <VARIABLE>`, that holds only that bucket's object permissions, and the
secret holds the variable as the JSON of Alchemy's `S3CredentialsValue`: `endpoint`,
`bucketName`, `region`, `accessKeyId` (the token's id) and `secretAccessKey` (the SHA-256 of its
value). `deploy` masks the JSON and the secret access key, and passes the variable to
`alchemy deploy`, where the app stack binds it as a Worker secret. A name is UPPER_SNAKE and
starts with none of `CLOUDFLARE_`, `RIGGING_` and `DEVKIT_`, and neither `.env.<stage>` nor
`stacks/stage-env.ts` may hold it. A variable added or a bucket changed applies on the next `up`;
until then `deploy` fails naming the variable. Buckets are in the default jurisdiction only: an
`eu` or `fedramp` bucket's credentials would name a resource that does not exist. A rerun of `up`
keeps each token, so its credentials do not rotate; renaming the variable mints a new one.

`up` needs these:

- `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`, with Account API Tokens Edit to mint the
  account token.
- A GitHub token with the `repo` scope, from `GITHUB_TOKEN`, `GITHUB_ACCESS_TOKEN` or
  `gh auth token`.
- The optional peer `@alchemy.run/github` in the app's `devDependencies`.
- An `origin` remote on GitHub, and the workflow file on `origin`'s `main` and stage branch.

`rigging stage check <stage>` is read only. It reports a missing or changed workflow file, a CI
stack that differs from `.env.<stage>` or rigging's token, an app plan that fails, and a latest
deploy run that failed. `rigging stage wait <stage>` waits for the deploy run of the stage
branch's head on `origin`, prints its id if it succeeded and fails otherwise.

The state store admits a run on a deployed stage only from `rigging stage`. An app stack
deploys only in GitHub Actions on the stage's branch, and only `destroy`, or `reset` on staging,
destroys it.

`rigging stage destroy <stage> --confirm <app>-website-<stage>` retires a deployed stage,
production included, with its D1 and Durable Object data. It prints the stage's inventory from
Alchemy's state, by name only, and refuses while a `rigging-deploy.yml` run on the stage's
branch is unfinished. It runs `alchemy destroy` on the app stack, then on `<app>-ci`, which
revokes the tokens and deletes the repository secret. It fails naming any state row, Worker, D1,
Durable Object namespace, custom domain, API token or repository secret left. A rerun
retries what Alchemy's state still holds; delete anything else it named by hand. `--dry-run` stops
after printing what it would do. It needs neither `.env.<stage>` nor a checkout of the stage's branch.
`rigging stage reset staging --confirm staging` destroys the app stack only, keeps the token and
the secret, then dispatches the workflow on `main` and follows the run.

## `rigging browser`

`rigging browser` runs the agent Chrome every agent shares: Chrome for Testing from Playwright's
browser cache (the newest `chromium-<revision>` in `~/Library/Caches/ms-playwright` or
`~/.cache/ms-playwright`), the profile `~/.local/share/agent-chrome-for-testing`, and CDP on
`http://127.0.0.1:9333`. It needs no Playwright dependency; without a cached Chrome it fails naming
`vp exec playwright install chromium`. macOS and Linux only.

```sh
rigging browser start                              # adopt it when 9333 answers, else launch it headless
rigging browser status                             # answering, browser version, mode; exits 3 unless answering
rigging browser login https://accounts.google.com  # sign in once, then it restarts headless
```

`start` launches the binary detached, headless, with a user-agent override that hides headless
mode from Cloudflare, and waits until CDP answers. `login` is for the operator: it closes the agent
Chrome over CDP, opens it with a window on the same profile and
port, waits until the operator closes that window or quits it, closes it again and runs `start`.
Changing modes closes every agent's tabs. `login` stops only the process that carries both the
profile and the port, and refuses when another process answers on 9333. Each command prints one JSON
document on stdout and human lines on stderr, and is safe to rerun.

## `rigging refs`

`rigging refs` gives agents and people the source of a project's dependencies and shared tools,
at the exact version the project uses. Run it as `vp exec rigging refs ...` from any folder in the
project, or pass `-p <dir>`.

```sh
vp exec rigging refs path effect                     # prints the absolute path of the effect source
vp exec rigging refs path platform-node              # @effect/platform-node, by the name after the slash
vp exec rigging refs path effect@latest              # Effect's latest release, whatever the lock holds
vp exec rigging refs path blood@0.0.21               # a global tool at a version that need not be installed
vp exec rigging refs path UsefulSoftwareCo/executor  # a GitHub repository at its default branch
vp exec rigging refs path executor                   # the same repository, once cached
vp exec rigging refs list                            # every ref: name, version, origin, path or not downloaded
vp exec rigging refs purge                           # delete copies unused for 30 days
vp exec rigging refs purge --all                     # delete the whole cache
vp exec rigging refs forget executor                 # delete a ref's cache entry and its copy
vp exec rigging refs forget effect@4.3.0             # delete only that release's entry and copy
```

`path` prints only the path on stdout and downloads the source first if the cache lacks it. It
resolves a name in this order:

1. A direct dependency in the project's `pnpm-lock.yaml` (lockfile version 9). The
   lock is the nearest one at or above the folder, inside the Git checkout. The workspace package
   is the nearest one at or above the folder that the lock lists as an importer. Its direct
   dependency wins. An alias such as `vite: npm:@voidzero-dev/vite-plus-core@8.4.2000` resolves to
   the version the real package's `bundledVersions` gives its name, `vite` 8.4.2, as an npm
   package, and `path` notes `vite 8.4.2 bundled in @voidzero-dev/vite-plus-core@8.4.2000` on
   stderr. Without that entry it resolves to the real package.
2. A name in the `bundledVersions` of a direct dependency, such as `rolldown` or `tsdown`, at that
   version. It ranks above transitive installs, so `rolldown` gives the 1.4.0 that vite-plus-core
   bundles, and `path` names the lock's other versions on stderr. When direct dependencies bundle
   different versions, `path` lists them and fails. The manifest comes from the workspace
   package's `node_modules`, or from the npm registry when it is not installed.
3. A transitive package in the lock. It must have one version in the lock. With several, `path` lists each version and what
   depends on it, and fails. When other versions exist beside the chosen one, `path` names them
   on stderr: `also in lock: 3.19.0 (via @effect/vitest)`.
4. A ref the project's `package.json` declares under `rigging.refs` (see
   [Project refs](#project-refs)).
5. A global ref: a row in rigging's table, or a package installed with `vp install -g`.
6. A cached repository whose name, or owner and name, equals the input, ignoring case and
   punctuation. With more than one, `path` lists them and fails.
7. A scoped package whose name after the slash equals the input. With more than one, `path` lists
   them and fails.

Otherwise `path` fails with `no ref named <name>`, lists up to 10 GitHub repositories with that
name by stars (or the 5 closest), and downloads nothing. Without GitHub's search it lists the
available names. GitHub calls use `GH_TOKEN`, `GITHUB_TOKEN` or the `gh` login when there is one,
since GitHub allows only 10 searches a minute without one.

A `<name>@<version>` or `<name>@<dist-tag>` input, such as `effect@4.3.0` or
`@astryxdesign/core@latest`, names an npm release the project need not use, so an agent can read
it before upgrading without touching `package.json` or the lock. The name resolves as above, so
`core@0.7.34` finds `@astryxdesign/core`, and a name nothing matches is taken as an npm name.
`path` notes the choice on stderr:
`@astryxdesign/core 0.7.34 (latest; lock has 0.7.19)`. An exact version needs no network once
cached; a dist-tag asks npm each time, since tags move. A release shares its cache entry and copy
with the same version from a lock, so after the upgrade `path <name>` gives the same folder.

A global tool takes `<name>@<version>` too, such as `blood@0.0.21`, and the tool need not be
installed. It takes no dist-tag, so `blood@latest` fails.

An `<owner>/<repo>` input names a GitHub repository at its default branch. GitHub gives its
canonical name, so case variants and renamed repositories share one copy. It is checked against
GitHub at most once a day and is then a cached repository.

A package's source comes from GitHub. The `repository` field of its npm manifest names the
repository and the package's folder in it. The commit is the first tag that exists of
`<name>@<version>`, `v<version>` and `<version>`. Only GitHub repositories are supported.

The global table holds two refs:

| Name     | Repository         | Version                      |
| -------- | ------------------ | ---------------------------- |
| `blood`  | `anomalyco/blood`  | the tag of `blood --version` |
| `t3code` | `pingdotgg/t3code` | the tag of `t3 --version`    |

A tool ref follows the version its command prints in the folder you run `rigging` from; `-p` does
not change that folder. In a project that pins Blood with `toolchain`, `blood --version` prints the
pinned version only when it is installed, and the default version otherwise. `blood@<version>`
gives the pinned source either way.

The cache lives in `$XDG_CACHE_HOME/rigging/refs/v1` (default `~/.cache/rigging/refs/v1`) and
every project shares it. Each copy is `<owner>/<repo>@<commit>/`, the full tree at that commit.
Packages released together from one commit share one copy. A copy never changes once written, so
`path` needs no network for a package version it has resolved before. `list` reads the lock and the
cache, shows each cached repository with the origin `cached`, and downloads no source. It asks
npm about a direct dependency that is not installed.

`path` needs `git` and `tar`. A tool ref needs its tool on `PATH`.

### Purge and forget

Each `path` records when it last used its copy. At most once a day, `path` deletes every copy no
`path` has used for 30 days, then the package, tag and tool entries left without a copy, and prints
nothing about it. A cached repository stays known, and its copy downloads again on next use.

- `purge` runs that now and prints each path it removed. `purge --all` deletes the whole cache.
- `forget <name>` resolves the name as `path` does, without asking GitHub, deletes its entry and the
  copy it names, and prints each path removed. The next `path` downloads it again; a forgotten
  repository's name no longer resolves until `path <owner>/<repo>` fetches it. Packages released
  together share a copy, so forgetting one removes it for the others too.

### Project refs

A project names a repository it needs at a fixed tag in its `package.json`, the nearest one at or
above the folder, inside the Git checkout:

```json
{
  "rigging": {
    "refs": {
      "mcp-server-mail": {
        "repo": "Infomaniak/mcp-server-mail",
        "tag": "2.4.0"
      }
    }
  }
}
```

`repo` is a GitHub `<owner>/<repo>` and `tag` is a tag in it, used as written. `path` checks the
tag against GitHub once and keeps the commit, since a tag does not move. `list` shows the ref
with the origin `package.json`.

- A project ref with the name of a global ref replaces it in this project.
- A project ref with the name of a package in the project's lock, or one a direct dependency
  bundles, makes every `refs` command but `purge` fail and name both files, since the lock would
  win. Rename the ref.
- An invalid `rigging.refs` makes every `refs` command but `purge` fail and name the file. A folder
  with no `package.json` has no project refs.

## `rigging worktree`

`rigging worktree` makes and removes Git worktrees for tasks, in any repository, so it runs
without installing rigging. The `--config` flag exempts rigging from pnpm's `minimumReleaseAge`
for this resolve only, so `@latest` is the newest release. An environment variable would also reach
the install `new` and `init` run, replacing the repository's own exclude list.

```sh
vp dlx --config.minimum-release-age-exclude=@mw10013/rigging -s --package @mw10013/rigging@latest rigging worktree new fix plan labels
```

```sh
rigging worktree new <words...> [--from <ref>] [--exact]   # a worktree and branch named for the words
rigging worktree init [worktree]                           # link the main checkout's .env files, install
rigging worktree cleanup [worktree]                        # stop its servers and orphans, keep it
rigging worktree remove [worktree] [--force]               # stop, then remove it and its branch once landed
rigging worktree list [--json]                             # this repository's worktrees
```

A worktree lives at `~/.t3/worktrees/<repo>/<name>` (`WT_ROOT` replaces `~/.t3/worktrees`), the
layout T3 Code lists. `new` starts from origin's default branch, links every untracked `.env` and
`.env.<suffix>` to the main checkout's, and runs `vp install --frozen-lockfile` when the package
files changed since the last install. `remove` refuses uncommitted changes, and refuses commits
not on the base unless a merged pull request carries the branch's tip or `--force` is given.
Every command but a plain `list` prints one JSON document on stdout, `{ "worktree": 1, ... }`,
success or failure, and human lines on stderr. A failure exits 1, a usage error 2.

## Testing

The presets in `core/test`, `core/browser-test` and `cloudflare/test` each return a plain config
object to spread and override. [`fixtures/local`](https://github.com/mw10013/rigging/tree/main/fixtures/local) is a working
local app on the presets.

`e2eConfig({ root, server, start })` reads the running `server` (default `e2e`) with
`runningServer`. A config that needs the server too, such as its tunnel `url`, reads it once
and passes the result as `server`:

```ts
const server = runningServer("e2e", import.meta.dirname);
export default defineConfig(e2eConfig({ root: import.meta.dirname, server }));
```

Each e2e run keeps its results in `.test-results/e2e/<start time>/`, made mode 700, since its
storage state and any traces a config turns on can hold sessions. `integProject(testStage, test)`
replaces the preset's fields with `test`'s, except `globalSetup`, which runs after
`@mw10013/rigging/cloudflare/integ-setup`.

## Developing

```sh
vp install
vp check
vp test run
vp run build
vp run smoke
```

To release, bump the version in the root `package.json` on `main`, then push the tag
`v<version>`. The Publish workflow checks, tests, builds and runs `npm publish`.
