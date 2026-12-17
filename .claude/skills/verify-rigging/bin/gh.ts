#!/usr/bin/env node
/**
 * The `gh` every step finds first on `PATH`: it refuses every call, so a drive never reaches
 * GitHub with the user's login, and appends the call to `$VERIFY_RIGGING_GH_LOG`.
 *
 * @module
 */
import process from "node:process";

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Data from "effect/Data";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Runtime from "effect/Runtime";

/** Already printed on stderr, so `runMain` only sets exit 1. */
class RefusedError extends Data.TaggedError("RefusedError") {
  readonly [Runtime.errorReported] = false;
}

const refuse = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const call = ["gh", ...process.argv.slice(2)].join(" ");
  const log = yield* Config.option(Config.String("VERIFY_RIGGING_GH_LOG"));
  if (Option.isSome(log))
    yield* fs.writeFileString(
      log.value,
      `${DateTime.formatIso(yield* DateTime.now)} ${process.cwd()} ${call}\n`,
      { flag: "a" },
    );
  yield* Console.error(
    `${call}: refused by verify-rigging; a drive never reaches GitHub`,
  );
  return yield* new RefusedError();
});

refuse.pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain);
