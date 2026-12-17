# Dev servers

`rigging server` runs an app's dev servers in the background, one per name, each on a port the server publishes. `start` launches a detached runner or adopts the running one and waits until it answers. `status` reports its state, `logs` reads and waits on its run log, `stop` ends it and waits for the exit line, and `port` gives a free port to a server that takes one as an argument.

## Sub-features

- `srv-start` launches the command under a runner and prints `state: "running"` with `pid`, `group`, `port` and `log` once the port answers.
- `srv-adopt` returns the running server's run when `start` runs again.
- `srv-status` prints the same JSON, and exits 3 for any state but `running`.
- `srv-logs` prints the run's last lines, follows them with `-f`, and waits for a line with `--wait <regex> --since <iso>`.
- `srv-stop` ends the runner and its process group and writes the run's exit line.
- `srv-port` writes `{"port","url"}` to `$RIGGING_ENDPOINT` and prints the port; without the variable it fails.
- `srv-exited` reports `ServerExitedError` when the command dies before it answers.

## How to get to it (user POV)

- A project's scripts: `"dev": "rigging server start dev -- <command>"`, `dev:status`, `dev:stop`, `dev:logs`, through `vp run`.
- `vp exec rigging server <command>` in a project that depends on rigging.
- From this checkout: `step ... --in app -- rigging server <command>`.

## Driving it with the rigging CLI

`step` below is `vpx .claude/skills/verify-rigging/scripts/step.ts`, run from the checkout's root.

Preconditions:

- Doctor passes on the current run.
- The scratch app exists at `$RUN/scratch/app`: `step server/00-app -- cp -R {fixtures}/app {scratch}/app`.

- **Start.** `step server/01-start --in app -- rigging server start dev -- node serve.ts`. Exit 0, stdout `state: "running"` with a `run`, `pid`, `group`, `port` and `startedAt`; stderr `ok    started the dev server (run <run>)`. Second views: `step server/02-curl -- curl -s http://127.0.0.1:<port>/` prints `verify-app stage=none`, and `step server/03-ps -- ps -p <pid>,<group>` lists both.
- **Adopt.** `step server/04-adopt --in app -- rigging server start dev -- node serve.ts`. Exit 0, the same `run` and `pid`; stderr `ok    adopted the running dev server (pid <pid>, run <run>)`. `step server/05-runs --in app -- ls .rigging/servers/dev/runs` still lists one log.
- **Status.** `step server/06-status --in app -- rigging server status dev`. Exit 0, the same JSON.
- **Logs.** `step server/07-logs --in app -- rigging server logs dev -n 5`. The first line is `==== dev start <time> run=<run> launcher=<pid> (<program>)`, then `verify-app listening on <port>`. Every line starts with an ISO UTC stamp.
- **Wait for a line.** `step server/08-wait --in app -- rigging server logs dev --wait 'listening on' --since <startedAt> --timeout 5`. Exit 0, prints the `listening on` line. `step server/09-wait-timeout --in app -- rigging server logs dev --wait never-printed --timeout 2` exits 1 with `error._tag` = `LogWaitTimeoutError`.
- **Stop.** `step server/10-stop --in app -- rigging server stop dev`. Exit 0, stderr `ok    stopped the dev server`. Second views: `step server/11-ps -- ps -p <pid>,<group>` lists neither and exits 1, `step server/12-log --in app -- rigging server logs dev -n 1` prints `==== dev exit run=<run> signal=SIGTERM`, and `step server/13-status --in app -- rigging server status dev` exits 3 with `state: "stopped"`.
- **Port.** `step server/14-port --in app --env RIGGING_ENDPOINT={scratch}/app/endpoint.json -- rigging server port`. Exit 0, prints a port. `step server/15-endpoint --in app -- cat endpoint.json` holds `{"port":<n>,"url":"http://localhost:<n>/"}`. `step server/16-port-unset --in app -- rigging server port` exits 1; stderr holds an `ERROR` block with `RIGGING_ENDPOINT is unset`, and stdout is empty. This is an exception to the JSON-on-stdout convention in the [README](./README.md).
- **Exited.** `step server/17-exited --in app -- rigging server start dev -- node -e 'process.exit(3)'`. Exit 1, stdout `error._tag` = `ServerExitedError`, and its message quotes the run's `==== dev exit run=<run> code=3` line.
- **Left for cleanup.** `step server/18-restart --in app -- rigging server start dev -- node serve.ts`, and leave it running. `cleanup.ts` then stops it by name (`$RUN/evidence/cleanup/01-stop-dev.*`, exit 0) and copies `app/.rigging/servers/dev/runs/` into `$RUN/evidence/cleanup/logs/app/dev/`, the exit line included.

## Gotchas

- The app root is the nearest `package.json` upward. Run every `server` step with `--in app`. Without it the step runs in scratch, which is its own app: the server lands in `$RUN/scratch/.rigging/servers/`, outside the recipe's `app`, though cleanup still stops it.
- `--since` defaults to when `logs --wait` began. Pass the time you acted, or a line written before the wait misses.
- Flags for `logs` go without `--` when run through a package script: `vp run dev:logs -n 80`.
- `status` exits 3 on purpose. A drive that treats any non-zero exit as a failure misreads a stopped server.
- `start` needs `ps` and `lsof`; without one it fails with `ToolMissingError` before it launches anything.
- The start line records the launcher and agent session variables. They are evidence of who started the server, not secrets.
