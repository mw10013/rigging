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
- From this checkout: `$RIG server <command>` from inside the app's directory.

## Driving it with the rigging CLI

Preconditions:

- Doctor passes. `E=$RUN/evidence/server`, `A=$RUN/scratch/app`.
- The scratch app exists. Make it once:

  ```sh
  mkdir -p $A && cd $A && printf '{"name":"verify-app","private":true}\n' > package.json
  cat > serve.mjs <<'EOF'
  import { writeFileSync } from "node:fs";
  import { createServer } from "node:http";

  const server = createServer((_, response) => {
    response.end(`verify-app stage=${process.env.ALCHEMY_STAGE ?? "none"}\n`);
  });
  server.listen(0, "127.0.0.1", () => {
    const { port } = server.address();
    console.log(`verify-app listening on ${port}`);
    writeFileSync(process.env.RIGGING_ENDPOINT, JSON.stringify({ port }));
  });
  EOF
  ```

  The server publishes its port the way `serverEndpoint()` does for Vite.

- **Start.** From `$A`, note `at=$(date -u +%Y-%m-%dT%H:%M:%SZ)` and run `$RIG server start dev -- node serve.mjs`. Exit 0, stdout `state: "running"` with a `run`, `pid`, `group` and `port`; stderr `ok    started the dev server (run <run>)`. Second view: `curl -s http://127.0.0.1:<port>/` prints `verify-app stage=none`, and `ps -p <pid>,<group>` lists both.
- **Adopt.** Run the same `start` again. Exit 0, the same `run` and `pid`; stderr `ok    adopted the running dev server (pid <pid>, run <run>)`. `ls .rigging/servers/dev/runs` still holds one log.
- **Status.** Run `$RIG server status dev`. Exit 0, the same JSON.
- **Logs.** Run `$RIG server logs dev -n 5`. The first line is `==== dev start <time> run=<run> launcher=<pid> (<program>)`, then `verify-app listening on <port>`. Every line starts with an ISO UTC stamp.
- **Wait for a line.** Run `$RIG server logs dev --wait 'listening on' --since $at --timeout 5`. Exit 0, prints the `listening on` line. With `--wait 'never-printed' --timeout 2` it exits 1, `error._tag` = `LogWaitTimeoutError`.
- **Stop.** Run `$RIG server stop dev`. Exit 0, stderr `ok    stopped the dev server`. Second view: `ps -p <pid>,<group>` lists neither, the run log's last line is `==== dev exit run=<run> signal=SIGTERM`, and `$RIG server status dev` exits 3 with `state: "stopped"`.
- **Port.** Run `RIGGING_ENDPOINT=$A/endpoint.json $RIG server port`. Exit 0, prints a port, and `endpoint.json` holds `{"port":<n>,"url":"http://localhost:<n>/"}`. Without the variable it exits 1 with `RIGGING_ENDPOINT is unset`.
- **Exited.** Run `$RIG server start dev -- node -e 'process.exit(3)'`. Exit 1, stdout `error._tag` = `ServerExitedError`, and its message quotes the run's `==== dev exit run=<run> code=3` line.
- **Proof.** Copy `$A/.rigging/servers/dev/runs/*.log` into `$E` before cleanup.

## Gotchas

- The app root is the nearest `package.json` upward. Run every command from `$A`; from `$C` it would act on rigging's own servers.
- `--since` defaults to when `logs --wait` began. Pass the time you acted, or a line written before the wait misses.
- Flags for `logs` go without `--` when run through a package script: `vp run dev:logs -n 80`.
- `status` exits 3 on purpose. A drive that treats any non-zero exit as a failure misreads a stopped server.
- `start` needs `ps` and `lsof`; without one it fails with `ToolMissingError` before it launches anything.
- The start line records the launcher and agent session variables. They are evidence of who started the server, not secrets.
