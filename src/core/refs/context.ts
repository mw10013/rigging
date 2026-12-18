import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Yaml from "effect/encoding/Yaml";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { appRoot } from "#rigging/core/app.ts";

import * as Cache from "./cache.ts";
import * as PnpmLock from "./pnpm-lock.ts";
import * as Process from "./process.ts";
import type * as Refs from "./refs.ts";
import { Repo } from "./source.ts";

export class LockfileUnreadableError extends Schema.TaggedError<LockfileUnreadableError>()(
  "LockfileUnreadableError",
  { message: Schema.String },
) {}

export class ProjectRefsInvalidError extends Schema.TaggedError<ProjectRefsInvalidError>()(
  "ProjectRefsInvalidError",
  { file: Schema.String, issue: Schema.String },
) {
  override get message() {
    return `${this.file}: rigging.refs is invalid: ${this.issue}`;
  }
}

export class ProjectRefShadowedError extends Schema.TaggedError<ProjectRefShadowedError>()(
  "ProjectRefShadowedError",
  { file: Schema.String, name: Schema.String, lockfile: Schema.String },
) {
  override get message() {
    return `${this.file}: rigging.refs.${this.name} has the name of a package in ${this.lockfile}, which resolves first; rename the ref`;
  }
}

/** A ref's name is a file name in the cache's index, so it holds no path separator and starts with no dot. */
const RefName = Schema.String.check(Schema.isPattern(/^\w[\w.-]*$/u));

/** Only `rigging.refs`: a change to the other `rigging` keys never breaks refs. */
const ProjectManifest = Schema.fromJsonString(
  Schema.Struct({
    rigging: Schema.optionalKey(
      Schema.Struct({
        refs: Schema.optionalKey(
          Schema.Record(
            RefName,
            Schema.Struct({ repo: Repo, tag: Schema.NonEmptyString }),
          ),
        ),
      }),
    ),
  }),
);

const Installed = Schema.fromJsonString(
  Schema.Struct({
    name: Schema.String,
    version: Schema.String,
    bundledVersions: Schema.optional(
      Schema.Record(Schema.String, Schema.String),
    ),
  }),
);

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

const bundledVersions = Effect.fnUntraced(function* (
  modules: string,
  declared: string,
  target: PnpmLock.Package,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = path.join(modules, declared, "package.json");
  const installed = Option.filter(
    (yield* fs.exists(file))
      ? yield* Schema.decodeEffect(Installed)(
          yield* fs.readFileString(file),
        ).pipe(Effect.option)
      : Option.none(),
    ({ name, version }) => name === target.name && version === target.version,
  );
  const bundled = Option.isSome(installed)
    ? installed.value.bundledVersions
    : yield* Cache.manifestOf(target).pipe(
        Effect.map((manifest) => manifest.bundledVersions),
        Effect.catchTag("SourceNotFoundError", () => Effect.succeed(undefined)),
      );
  return [declared, new Map(Object.entries(bundled ?? {}))] as const;
});

const projectAt = Effect.fn("Context.projectAt")(function* (
  directory: string,
  start: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = path.join(directory, "pnpm-lock.yaml");
  const lock = yield* Effect.fromResult(
    Yaml.parseAll(yield* fs.readFileString(file)),
  ).pipe(
    Effect.flatMap((documents) =>
      Schema.decodeUnknownEffect(PnpmLock.Lockfile)(documents.at(-1)),
    ),
    Effect.mapError(
      () =>
        new LockfileUnreadableError({
          message: `${file} is not a pnpm lockfile version 9.0`,
        }),
    ),
  );
  const relative = path.relative(directory, start).split(path.sep).join("/");
  const importer = PnpmLock.importerOf(lock, relative);
  const project = PnpmLock.project(lock, importer);
  const modules = path.join(directory, importer, "node_modules");
  const bundles = new Map(
    yield* Effect.forEach(
      project.direct,
      ([declared, target]) => bundledVersions(modules, declared, target),
      { concurrency: 8 },
    ),
  );
  return { project, bundles };
});

const projectRefsAt = Effect.fn("Context.projectRefsAt")(function* (
  start: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* Effect.sync(() => appRoot(start));
  if (root === undefined) return Option.none();
  const file = path.join(root, "package.json");
  const manifest = yield* Schema.decodeEffect(ProjectManifest)(
    yield* fs.readFileString(file),
  ).pipe(
    Effect.mapError(
      (error) => new ProjectRefsInvalidError({ file, issue: error.message }),
    ),
  );
  return Option.some({
    file,
    refs: new Map<string, Refs.ProjectRef>(
      Object.entries(manifest.rigging?.refs ?? {}),
    ),
  });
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
  const loaded = Option.isSome(found)
    ? Option.some(yield* projectAt(found.value, start))
    : Option.none();
  const declared = yield* projectRefsAt(start);
  if (
    Option.isSome(found) &&
    Option.isSome(loaded) &&
    Option.isSome(declared)
  ) {
    const { project, bundles } = loaded.value;
    const shadowed = [...declared.value.refs.keys()].find(
      (name) =>
        project.direct.has(name) ||
        project.installs.has(name) ||
        [...bundles.values()].some((bundled) => bundled.has(name)),
    );
    if (shadowed !== undefined)
      return yield* new ProjectRefShadowedError({
        file: declared.value.file,
        name: shadowed,
        lockfile: path.join(found.value, "pnpm-lock.yaml"),
      });
  }
  const context: Refs.Context = {
    project: Option.map(loaded, ({ project }) => project),
    npmGlobals: yield* npmGlobals(),
    bundles: Option.match(loaded, {
      onNone: () => new Map<string, ReadonlyMap<string, string>>(),
      onSome: ({ bundles }) => bundles,
    }),
    projectRefs: Option.match(declared, {
      onNone: () => new Map<string, Refs.ProjectRef>(),
      onSome: ({ refs }) => refs,
    }),
    cachedRepos: yield* Cache.repos(yield* Cache.root),
  };
  return context;
});
