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
rigging local start <dev|e2e> -- <command...> # Cloudflare: the server on this checkout's stage
rigging local destroy <dev|e2e>               # Cloudflare: stop the server, destroy the stage
rigging stage up|check|wait <stage>           # Cloudflare: Workers Builds deploys
rigging stage reset|destroy <stage>           # Cloudflare: tear a deployed stage down
rigging logs show|follow|wait <stage>         # Cloudflare: a deployed stage's Worker logs
rigging refs status|sync project [name]       # reading copies of the project's pinned dependencies
rigging refs status|sync global <name>|--all  # reading copies of shared tool sources and docs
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

`rigging local` runs this checkout's `dev` and `e2e` stages, named `<environment>-$USER`, so
`$USER` must be lowercase letters and digits. `start` is `rigging server start` with
`ALCHEMY_STAGE` and `SANDBOX_ENVIRONMENT` set in the command's environment, so `alchemy dev`
needs no `--stage`. `destroy` stops the server and runs `alchemy destroy --stage <stage> --yes`;
it succeeds when nothing is left to destroy, so it is safe to rerun. `test` stages belong to the
integ files, which deploy and destroy their own.

`rigging stage up` gives each deployed stage's Workers Builds configuration one canonical shape,
and `check` reports any drift from it. Builds watches every path. An app whose repository holds
files that never change its Worker lists them in its `package.json`, and a push that changes
only those files does not build either stage:

```json
{ "rigging": { "buildPathExcludes": ["main.journal", "years/*"] } }
```

A rule is a path, with `*` only at its start or end. Builds still builds a push of no files, or
of 3000 or more files or 20 or more commits. A changed list applies at the next `up`.

Both stages deploy with one build token per app, `rigging <app>`, which `up` makes and owns. It
never picks among the account's other tokens. Builds accepts only a user API token, so the token
belongs to the user whose `CLOUDFLARE_API_TOKEN` runs `up`, and a team's builds break when that
user leaves. When the token is missing, `up` mints a user API token with the permissions that
`buildTokenGrants` in `src/cloudflare/deployed-stage.ts` lists, and registers it with Builds. It
first deletes a dead Builds record and every API token of that name, so a run that stopped
halfway converges. When the token's permissions differ from the list, `up` updates the API token
in place, which keeps its id and secret. Only these two writes need User API Tokens Edit on
`CLOUDFLARE_API_TOKEN`. `up` settles the token before it deploys anything, so a missing
permission fails first. `up --dry-run` prints the change to the token, and `check` reports a
missing token or permissions that differ.

`rigging stage destroy <stage> --confirm <app>-website-<stage>` retires a deployed stage,
production included, with its D1 and Durable Object data. It is the only command that destroys
production: the state store refuses `alchemy destroy` on a deployed stage unless `destroy` (or
`reset`, on staging) runs it. It prints the stage's inventory from Alchemy's state, by name only,
and refuses while a build of the Website runs. It then deletes the Website's build configuration,
runs `alchemy destroy`, and fails naming any state row, Worker, D1, Durable Object namespace,
build configuration or custom domain left. Each step starts from what is there now, so a rerun
finishes a destroy that failed. `--dry-run` stops after printing what it would do. It needs
`CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`, and neither `.env.<stage>` nor a checkout of
the stage's branch. `reset staging` runs the same steps, then `up`.

## `rigging refs`

`rigging refs` keeps reading copies of source code and docs for agents and people to search. Run
it as `vp exec rigging refs ...`. `status` reads only and touches no network. `sync` downloads.

```sh
vp exec rigging refs sync project               # every supported dependency the project declares
vp exec rigging refs status project effect      # one: astryx, effect, alchemy, distilled, stylex, xstate
vp exec rigging refs sync global t3code         # one global reference
vp exec rigging refs status global --all        # every global reference, present or missing
```

Project references follow the exact dependency pins in the repository root's `package.json`,
`catalog:` pins included. `-p <dir>` points at another repository. `sync project` adds `/refs` to
`.gitignore`, creates `refs/`, and downloads each release's source into `refs/<name>/`. It reuses a
snapshot that matches its pin. It checks every pin before the first download and stops at the
first dependency that fails. It never replaces a `refs/<name>` it did not create.

Every worktree of a repository shares the main checkout's `refs/`. A linked worktree gets a `refs`
symlink to it, and the repository's `.git/info/exclude` gets `/refs`, so the main checkout's copy
stays untracked. `sync` refuses to replace a snapshot whose version another worktree still pins exactly. A worktree
of a bare repository is refused, since no main checkout holds `refs/`. So is a linked worktree of a
checkout made with `git init --separate-git-dir`, since Git does not record where that checkout
is. Run `sync` in the main checkout instead.

Global references are shared by every project: `cloudflare-docs`, `cloudflare-cli`,
`chrome-devtools`, `t3code`, `cursor-plugins`, `reaper-docs`, `hledger`, `vite-plus`, `vite` and
`vitest`. They live in one directory, given with `--directory` or saved in
`$XDG_CONFIG_HOME/rigging/refs.json` (default `~/.config/rigging/refs.json`):

```json
{ "directory": "/Users/me/Projects" }
```

The saved path must be absolute. `--directory` overrides it. With neither, the command fails. A
sync writes `.ref.json` into each copy it makes, and replaces only a folder that holds one. It
leaves any other folder, symlink or file of that name alone and fails, so move it aside first.
Copies made by the Tools `refs` command have no `.ref.json`; `status` reports them as
`present, unmanaged`. `sync global --all` syncs each reference in turn, prints a summary, and
fails if any failed.

One `sync` runs at a time in each `refs/` and in the global directory; a second one fails at once
and names the first. This holds for every global name, so two global syncs of different
references do not run together. A sync that was killed leaves nothing in the way: the next one
removes its lock and its half-made copy. If the error names a process that is not a sync, remove
the lock folder it names.

`sync` needs `git`, `curl` and `tar`. A tool's source matches the version its own CLI reports, so
`cloudflare-cli`, `chrome-devtools`, `t3code` and `hledger` need `cf`, `chrome-devtools`, `t3` and
`hledger` on `PATH`. `vite-plus`, `vite` and `vitest` read the global `vp`. `reaper-docs` alone
needs `linkedom` and `turndown` in the project (`vp add -D linkedom turndown`) and all2md
(`uv tool install 'all2md[pdf]'`).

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
