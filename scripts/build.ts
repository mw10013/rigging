import * as path from "node:path";

import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

import { run } from "./process.ts";

export const ROOT = path.resolve(import.meta.dirname, "..");
export const SOURCE = path.join(ROOT, "src");
export const OUTPUT = path.join(ROOT, "dist");

const Targets = Schema.Record(Schema.String, Schema.String);
export const SourceManifest = Schema.StructWithRest(
  Schema.Struct({ exports: Targets, bin: Targets }),
  [Schema.Record(Schema.String, Schema.Unknown)],
);
const decodeSourceManifest = Schema.decodeUnknownEffect(
  Schema.fromJsonString(SourceManifest),
);

export const readWorkspace = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const decode = Schema.decodeUnknownEffect(
    Schema.fromJsonString(
      Schema.Struct({ version: Schema.String, packageManager: Schema.String }),
    ),
  );
  return yield* decode(
    yield* fs.readFileString(path.join(ROOT, "package.json")),
  );
});

const built = (target: string, extension: ".d.mts" | ".mjs") =>
  `./dist/${target.replace(/^\.\//u, "").replace(/\.ts$/u, extension)}`;

export const entriesOf = (
  source: typeof SourceManifest.Type,
): readonly string[] => {
  const { exports, bin } = source;
  return [...Record.values(exports), ...Record.values(bin)];
};

/** A bin path has no leading `./`: npm 12 drops such a bin from the package it publishes. */
export const builtManifest = (
  source: typeof SourceManifest.Type,
  version?: string,
) => {
  const { exports, bin } = source;
  return {
    ...Struct.omit(source, ["//", "imports", "private"]),
    ...(version === undefined ? {} : { version }),
    exports: Record.map(exports, (target) => ({
      types: built(target, ".d.mts"),
      default: built(target, ".mjs"),
    })),
    bin: Record.map(bin, (target) =>
      built(target, ".mjs").replace(/^\.\//u, ""),
    ),
  };
};

/** `vp pack` runs in `src`, so Rolldown reads `src/package.json`'s peer dependencies and leaves them external. */
export const build = Effect.fn("Build.build")(function* (
  outDirectory: string = OUTPUT,
  version?: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const source = yield* decodeSourceManifest(
    yield* fs.readFileString(path.join(SOURCE, "package.json")),
  );
  const entries = entriesOf(source);
  yield* fs.remove(outDirectory, { recursive: true, force: true });
  yield* run(SOURCE, path.join(ROOT, "node_modules/.bin/vp"), [
    "pack",
    ...entries,
    "--unbundle",
    "--dts",
    "--root",
    ".",
    "--tsconfig",
    "tsconfig.build.json",
    "--no-config",
    "-d",
    path.join(outDirectory, "dist"),
  ]);
  const manifest = builtManifest(source, version);
  yield* fs.writeFileString(
    path.join(outDirectory, "package.json"),
    `${JSON.stringify(manifest, null, 2)}\n`,
  );
  for (const target of Object.values(manifest.bin))
    yield* fs.chmod(path.join(outDirectory, target), 0o755);
  return { directory: outDirectory, entries: entries.length };
});
