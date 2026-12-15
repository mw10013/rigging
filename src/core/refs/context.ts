import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Yaml from "effect/encoding/Yaml";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as PnpmLock from "./pnpm-lock.ts";
import * as Process from "./process.ts";
import type * as Refs from "./refs.ts";

export class LockfileUnreadableError extends Schema.TaggedError<LockfileUnreadableError>()(
  "LockfileUnreadableError",
  { message: Schema.String },
) {}

const GlobalPackages = Schema.fromJsonString(
  Schema.Array(Schema.Struct({ name: Schema.String, version: Schema.String })),
);

const lockDirectory = Effect.fnUntraced(function* (start: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  for (let directory = start; ; directory = path.dirname(directory)) {
    if (yield* fs.exists(path.join(directory, "pnpm-lock.yaml")))
      return Option.some(directory);
    if (
      (yield* fs.exists(path.join(directory, ".git"))) ||
      path.dirname(directory) === directory
    )
      return Option.none<string>();
  }
});

const projectAt = Effect.fn("Context.projectAt")(function* (
  directory: string,
  start: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = path.join(directory, "pnpm-lock.yaml");
  const lock = yield* Effect.fromResult(
    Yaml.parse(yield* fs.readFileString(file)),
  ).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(PnpmLock.Lockfile)),
    Effect.mapError(
      () =>
        new LockfileUnreadableError({
          message: `${file} is not a pnpm lockfile version 9.0`,
        }),
    ),
  );
  const relative = path.relative(directory, start).split(path.sep).join("/");
  return PnpmLock.project(lock, PnpmLock.importerOf(lock, relative));
});

const globalVp = Effect.fnUntraced(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const executable = path.sep === "\\" ? "vp.exe" : "vp";
  for (const entry of (yield* Config.String("PATH")).split(
    path.sep === "\\" ? ";" : ":",
  ))
    if (
      path.isAbsolute(entry) &&
      !entry.split(/[\\/]/u).includes("node_modules") &&
      (yield* fs.exists(path.join(entry, executable)))
    )
      return Option.some(path.join(entry, executable));
  return Option.none<string>();
});

const npmGlobals = Effect.fn("Context.npmGlobals")(function* () {
  const vp = yield* globalVp();
  if (Option.isNone(vp)) return [];
  return yield* Schema.decodeEffect(GlobalPackages)(
    yield* Process.run(".", vp.value, ["list", "-g", "--json"]),
  );
});

export const load = Effect.fn("Context.load")(function* (directory: string) {
  const path = yield* Path.Path;
  const start = path.resolve(directory);
  const found = yield* lockDirectory(start);
  const context: Refs.Context = {
    project: Option.isSome(found)
      ? Option.some(yield* projectAt(found.value, start))
      : Option.none(),
    npmGlobals: yield* npmGlobals(),
  };
  return context;
});
