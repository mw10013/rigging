import * as path from "node:path";

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { build, OUTPUT, readWorkspace, ROOT } from "./build.ts";

Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const { version } = yield* readWorkspace;
  const built = yield* build(OUTPUT, version);
  for (const file of ["LICENSE", "README.md"])
    yield* fs.copyFile(path.join(ROOT, file), path.join(OUTPUT, file));
  yield* Console.error(
    `built @mw10013/rigging ${version} into ${built.directory}`,
  );
}).pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain);
