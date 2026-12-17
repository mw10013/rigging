import * as path from "node:path";

import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as ChildProcess from "effect/process/ChildProcess";

import { capture } from "#rigging/core/child-process.ts";
import { CommandFailedError, run } from "#scripts/process.ts";

export const PASSED = "Model checking completed. No error has been found.";

/**
 * Runs TLC on `spec` with `config`, using the Java and tla2tools that the repo's `mise.toml` pins,
 * and returns its output. A broken rule is TLC's answer, not a failure, so the exit code is not read.
 * `spec` sits inside the repo so mise finds `mise.toml`; `-metadir` keeps TLC's `states/` out of it.
 */
export const tlc = Effect.fn("Tlc.check")(function* (
  spec: string,
  config: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const directory = path.dirname(spec);
  yield* run(directory, "mise", ["install", "--quiet"]);
  const tools = (yield* run(directory, "mise", [
    "where",
    "http:tla2tools",
  ])).trim();
  const meta = yield* fs.makeTempDirectoryScoped({ prefix: "tlc-" });
  const java = [
    "exec",
    "--",
    "java",
    "-XX:+UseParallelGC",
    "-cp",
    path.join(tools, "tla2tools.jar"),
    "tlc2.TLC",
    "-cleanup",
    "-metadir",
    meta,
    "-workers",
    "auto",
    "-config",
    path.basename(config),
    path.basename(spec),
  ];
  const output = yield* capture(
    ChildProcess.make("mise", java, {
      cwd: directory,
      stdin: "ignore",
      extendEnv: true,
    }),
  ).pipe(
    Effect.mapError(
      (error) =>
        new CommandFailedError({
          command: ["mise", ...java].join(" "),
          directory,
          detail: error.message,
        }),
    ),
  );
  return output.stdout + output.stderr;
}, Effect.scoped);
