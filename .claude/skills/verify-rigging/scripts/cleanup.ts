#!/usr/bin/env vpx
import * as path from "node:path";
import process from "node:process";

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as Console from "effect/Console";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Runtime from "effect/Runtime";

import { evidenceOf, loadRun, record, recordsUnder, scratchOf } from "./run.ts";

/** A server's run logs: `<app>/.rigging/servers/<name>/runs`, kept after the server stops. */
const RUN_LOGS = /(?:^|\/)\.rigging\/servers\/(?<name>[^/]+)\/runs$/u;
/** A server's record: `<app>/.rigging/servers/<name>/record.json`. */
const SERVER =
  /^(?<app>.+)\/\.rigging\/servers\/(?<name>[^/]+)\/record\.json$/u;

class ServersStillRecordedError extends Data.TaggedError(
  "ServersStillRecordedError",
)<{ readonly files: readonly string[] }> {
  readonly [Runtime.errorReported] = false;
  override get message() {
    return `cleanup: servers still recorded, scratch kept:\n${this.files.join("\n")}`;
  }
}

const cleanup = Command.make(
  "cleanup",
  {
    stamp: Flag.String("run").pipe(
      Flag.optional,
      Flag.withDescription("The run's stamp; default the current run"),
    ),
  },
  Effect.fn("Cleanup.cleanup")(function* ({ stamp }) {
    const fs = yield* FileSystem.FileSystem;
    const run = yield* loadRun(Option.getOrUndefined(stamp));
    const scratch = scratchOf(run);
    const evidence = path.join(evidenceOf(run), "cleanup");
    const servers = (yield* recordsUnder(scratch)).map((file) => {
      const { app = "", name = "" } = SERVER.exec(file)?.groups ?? {};
      return { app, name };
    });
    for (const [index, { app, name }] of servers.entries()) {
      const stop = yield* record(
        run,
        path.join(
          evidence,
          `${String(index + 1).padStart(2, "0")}-stop-${name}`,
        ),
        app,
        ["rigging", "server", "stop", name],
      );
      yield* Console.log(
        `== stop ${name} in ${app} exit=${String(stop.exitCode)}\n${stop.stderr}`,
      );
    }
    const logs = (yield* fs.exists(scratch))
      ? (yield* fs.readDirectory(scratch, { recursive: true })).filter(
          (entry) => RUN_LOGS.test(entry),
        )
      : [];
    for (const entry of logs)
      yield* fs.copy(
        path.join(scratch, entry),
        path.join(evidence, "logs", entry.replace(RUN_LOGS, "/$<name>")),
        { overwrite: true },
      );
    const left = yield* recordsUnder(scratch);
    if (left.length > 0)
      return yield* new ServersStillRecordedError({ files: left });
    yield* fs.remove(scratch, { recursive: true, force: true });
    const kept = yield* fs.readDirectory(evidenceOf(run), { recursive: true });
    yield* Console.log(
      `cleanup: stopped ${String(servers.length)} server(s), kept ${String(logs.length)} run log folder(s), removed ${scratch}; ${String(kept.length)} evidence entries kept in ${evidenceOf(run)}`,
    );
  }),
).pipe(
  Command.withDescription(
    "Stop every server recorded under the run's scratch with `rigging server stop <name>` from its app, then copy every server's run logs into $RUN/evidence/cleanup/logs/<app>/<name>/ and delete scratch. Never kills by process name.",
  ),
);

Command.runWith(cleanup, { version: "1.0.0" })(process.argv.slice(2)).pipe(
  Effect.provide(NodeServices.layer),
  NodeRuntime.runMain,
);
