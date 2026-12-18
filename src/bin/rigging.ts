#!/usr/bin/env vpx
/**
 * The shebang is `vpx`, not `node`: `stage` imports the app's `stacks/stage-env.ts`, whose
 * imports (`#backend/…`) can reach syntax Node's built-in type stripping refuses.
 *
 * @module
 */
import { runCli } from "#rigging/core/cli.ts";

const [group, ...args] = process.argv.slice(2);

if (group === "server")
  runCli((await import("#rigging/core/server/command.ts")).command, args);
else if (group === "browser")
  runCli((await import("#rigging/core/browser/command.ts")).command, args);
else if (group === "stage")
  runCli((await import("#rigging/cloudflare/deployed-stage.ts")).command, args);
else if (group === "local")
  runCli((await import("#rigging/cloudflare/local.ts")).command, args);
else if (group === "logs")
  runCli((await import("#rigging/cloudflare/logs.ts")).command, args);
else if (group === "refs")
  runCli((await import("#rigging/core/refs/command.ts")).command, args);
else if (group === "worktree")
  runCli((await import("#rigging/core/worktree/command.ts")).command, args);
else {
  process.stderr.write(
    [
      "usage: rigging <command> [...]",
      "",
      "  server    start, stop, status and logs of this app's local servers",
      "  browser   the shared agent Chrome: start headless, login with a window, status",
      "  local     this checkout's dev and e2e stages: start a server, destroy a stage (Cloudflare)",
      "  stage     staging and production deploys from GitHub Actions (Cloudflare)",
      "  logs      a deployed stage's Worker logs (Cloudflare)",
      "  refs      source of the project's dependencies and shared tools: path and list",
      "  worktree  make, set up, clean up, remove and list this repository's task worktrees",
      "",
    ].join("\n"),
  );
  process.exitCode = group === undefined || group === "--help" ? 0 : 2;
}
