import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Yaml from "effect/encoding/Yaml";
import * as FileSystem from "effect/FileSystem";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import * as Process from "./process.ts";

class RefError extends Schema.TaggedError<RefError>()("RefError", {
  message: Schema.String,
}) {}

export const sources = {
  astryx: {
    repository: "meta/astryx",
    dependency: "@astryxdesign/core",
    tag: "v",
  },
  effect: {
    repository: "Effect-TS/effect",
    dependency: "effect",
    tag: "effect@",
  },
  alchemy: {
    repository: "alchemy-run/alchemy",
    dependency: "alchemy",
    tag: "v",
  },
  distilled: {
    repository: "alchemy-run/distilled",
    dependency: "@distilled.cloud/stripe",
    tag: "v",
  },
  stylex: {
    repository: "meta/stylex",
    dependency: "@stylexjs/stylex",
    tag: "",
  },
  xstate: {
    repository: "statelyai/xstate",
    dependency: "xstate",
    tag: "xstate@",
  },
} as const;
export type Reference = keyof typeof sources;

export const tagRef = (reference: Reference, version: string) =>
  `refs/tags/${sources[reference].tag}${version}`;

const WorkspaceCatalogs = Schema.Struct({
  catalog: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  catalogs: Schema.optional(
    Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.String)),
  ),
});

const Version = Schema.String.check(
  Schema.isPattern(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/u),
);
const Commit = Schema.String.check(Schema.isPattern(/^[a-f0-9]{40}$/u));
const Manifest = Schema.fromJsonString(
  Schema.Struct({
    dependencies: Schema.optional(Schema.Record(Schema.String, Schema.String)),
    devDependencies: Schema.optional(
      Schema.Record(Schema.String, Schema.String),
    ),
  }),
);
const declares = (manifest: typeof Manifest.Type, reference: Reference) => {
  const { dependency } = sources[reference];
  return (
    manifest.dependencies?.[dependency] !== undefined ||
    manifest.devDependencies?.[dependency] !== undefined
  );
};

const Snapshot = Schema.fromJsonString(
  Schema.Struct({
    repository: Schema.String,
    version: Version,
    commit: Commit,
    fetchedAt: Schema.String,
  }),
  { space: 2 },
);
type Snapshot = typeof Snapshot.Type;
const decode = <A, I>(schema: Schema.Codec<A, I>, input: I, file: string) =>
  Schema.decodeEffect(schema)(input).pipe(
    Effect.mapError(() => new RefError({ message: `Invalid ${file}` })),
  );

export interface GitFacts {
  readonly root: string;
  readonly gitDir: string;
  readonly common: string;
  readonly coreWorktree: Option.Option<string>;
  readonly bare: boolean;
  readonly firstWorktree: Option.Option<string>;
}

export type Checkout =
  | { readonly _tag: "Main"; readonly root: string; readonly refs: string }
  | {
      readonly _tag: "Linked";
      readonly root: string;
      readonly main: string;
      readonly common: string;
      readonly refs: string;
    };

const mainOf = (facts: GitFacts, path: Path.Path) => {
  if (facts.gitDir === facts.common) return Option.some(facts.root);
  if (Option.isSome(facts.coreWorktree)) return facts.coreWorktree;
  if (facts.bare) return Option.none();
  if (path.basename(facts.common) === ".git")
    return Option.some(path.dirname(facts.common));
  return facts.firstWorktree;
};

export const locate = (
  facts: GitFacts,
  path: Path.Path,
): Result.Result<Checkout, RefError> => {
  const main = mainOf(facts, path);
  if (Option.isNone(main))
    return Result.fail(
      new RefError({
        message: `${facts.root} belongs to a bare repository, which has no main checkout to hold refs/`,
      }),
    );
  const refs = path.join(main.value, "refs");
  return Result.succeed(
    main.value === facts.root
      ? { _tag: "Main", root: facts.root, refs }
      : {
          _tag: "Linked",
          root: facts.root,
          main: main.value,
          common: facts.common,
          refs,
        },
  );
};

export type Found =
  | { readonly _tag: "Missing" }
  | { readonly _tag: "Unmanaged" }
  | { readonly _tag: "Snapshot"; readonly snapshot: Snapshot };

export interface Want {
  readonly repository: string;
  readonly version: string;
}

const matches = (snapshot: Snapshot, want: Want) =>
  snapshot.repository === want.repository && snapshot.version === want.version;

const describe = (reference: Reference, found: Found, want: Want) =>
  Match.valueTags(found, {
    Missing: () => `${reference}: missing; want ${want.version}`,
    Unmanaged: () =>
      `${reference}: present, unmanaged (no .ref.json; sync refuses to replace it); want ${want.version}`,
    Snapshot: ({ snapshot }) =>
      `${reference}: ${matches(snapshot, want) ? "ok" : "stale"}; have ${snapshot.version}, want ${want.version}; commit ${snapshot.commit}`,
  });

export interface OtherPin {
  readonly directory: string;
  readonly version: string;
}

export type Plan =
  | { readonly _tag: "Reuse"; readonly snapshot: Snapshot }
  | { readonly _tag: "Download"; readonly replacing: Option.Option<Snapshot> }
  | {
      readonly _tag: "Refuse";
      readonly reason:
        | { readonly _tag: "Unmanaged" }
        | ({ readonly _tag: "PinnedElsewhere" } & OtherPin);
    };

export const decide = (
  found: Found,
  want: Want,
  others: readonly OtherPin[],
): Plan =>
  Match.valueTags(found, {
    Missing: (): Plan => ({ _tag: "Download", replacing: Option.none() }),
    Unmanaged: (): Plan => ({ _tag: "Refuse", reason: { _tag: "Unmanaged" } }),
    Snapshot: ({ snapshot }): Plan => {
      if (matches(snapshot, want)) return { _tag: "Reuse", snapshot };
      const pinned =
        snapshot.version === want.version
          ? undefined
          : others.find((other) => other.version === snapshot.version);
      return pinned === undefined
        ? { _tag: "Download", replacing: Option.some(snapshot) }
        : { _tag: "Refuse", reason: { _tag: "PinnedElsewhere", ...pinned } };
    },
  });

const gitFacts = Effect.fn("Project.gitFacts")(function* (directory: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* Process.run(directory, "git", [
    "rev-parse",
    "--show-toplevel",
  ]);
  const common = yield* Process.run(root, "git", [
    "rev-parse",
    "--path-format=absolute",
    "--git-common-dir",
  ]);
  const gitDir = yield* Process.run(root, "git", [
    "rev-parse",
    "--path-format=absolute",
    "--git-dir",
  ]);
  const coreWorktree = yield* Process.run(root, "git", [
    "--git-dir",
    common,
    "config",
    "--get",
    "core.worktree",
  ]).pipe(
    Effect.option,
    Effect.flatMap((worktree) =>
      Effect.transposeOption(
        Option.map(worktree, (worktree) =>
          fs.realPath(path.resolve(common, worktree)),
        ),
      ),
    ),
  );
  const bare = yield* Process.run(root, "git", [
    "--git-dir",
    common,
    "rev-parse",
    "--is-bare-repository",
  ]);
  const facts: GitFacts = {
    root,
    gitDir,
    common,
    coreWorktree,
    bare: bare === "true",
    firstWorktree: Option.none(),
  };
  if (facts.bare || Option.isSome(mainOf(facts, path))) return facts;
  const first = (yield* Process.run(root, "git", [
    "worktree",
    "list",
    "--porcelain",
    "-z",
  ])).split("\0")[0];
  return {
    ...facts,
    firstWorktree: Option.some(
      yield* fs.realPath((first ?? "").slice("worktree ".length)),
    ),
  };
});

const checkout = Effect.fn("Project.checkout")(function* (directory: string) {
  return yield* Effect.fromResult(
    locate(yield* gitFacts(directory), yield* Path.Path),
  );
});

export const version = Effect.fn("Project.version")(function* (
  root: string,
  reference: Reference = "effect",
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = path.join(root, "package.json");
  const manifest = yield* decode(
    Manifest,
    yield* fs.readFileString(file),
    file,
  );
  const { dependency } = sources[reference];
  let pin =
    manifest.dependencies?.[dependency] ??
    manifest.devDependencies?.[dependency];
  if (pin === undefined)
    return yield* new RefError({
      message: `${file}: ${dependency} is not declared`,
    });
  if (pin.startsWith("catalog:")) {
    const workspaceFile = path.join(root, "pnpm-workspace.yaml");
    if (!(yield* fs.exists(workspaceFile)))
      return yield* new RefError({
        message: `${dependency}: ${pin} needs ${workspaceFile}`,
      });
    const yaml = yield* fs.readFileString(workspaceFile);
    const workspace = yield* Effect.try({
      try: () => Yaml.parse(yaml),
      catch: () => new RefError({ message: `Invalid ${workspaceFile}` }),
    }).pipe(
      Effect.flatMap((value) =>
        Schema.decodeUnknownEffect(WorkspaceCatalogs)(value),
      ),
      Effect.mapError(
        () => new RefError({ message: `Invalid ${workspaceFile}` }),
      ),
    );
    const catalog = pin.slice("catalog:".length);
    pin = (
      catalog === "" || catalog === "default"
        ? (workspace.catalog ?? workspace.catalogs?.default)
        : workspace.catalogs?.[catalog]
    )?.[dependency];
  }
  return yield* Schema.decodeUnknownEffect(Version)(pin).pipe(
    Effect.mapError(
      () =>
        new RefError({
          message: `${file}: ${dependency} must have an exact version pin`,
        }),
    ),
  );
});

const init = Effect.fn("Project.init")(function* (project: Checkout) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const ignore = path.join(project.root, ".gitignore");
  const before = (yield* fs.exists(ignore))
    ? yield* fs.readFileString(ignore)
    : "";
  const lines = new Set(before.split("\n").map((line) => line.trimEnd()));
  const after = lines.has("/refs")
    ? before
    : lines.has("/refs/")
      ? before
          .split("\n")
          .map((line) =>
            line.trimEnd() === "/refs/"
              ? line.replace("/refs/", "/refs")
              : line,
          )
          .join("\n")
      : `${before}${before === "" || before.endsWith("\n") ? "" : "\n"}/refs\n`;
  if (after !== before) yield* fs.writeFileString(ignore, after);
  yield* fs.makeDirectory(project.refs, { recursive: true });
  if ((yield* fs.realPath(project.refs)) !== project.refs)
    return yield* new RefError({
      message: `${project.refs} must be a real directory in the main checkout`,
    });
  if (project._tag === "Main") return;
  const exclude = path.join(project.common, "info", "exclude");
  const excluded = (yield* fs.exists(exclude))
    ? yield* fs.readFileString(exclude)
    : "";
  if (!excluded.split("\n").some((line) => line.trimEnd() === "/refs")) {
    yield* fs.makeDirectory(path.dirname(exclude), { recursive: true });
    yield* fs.writeFileString(
      exclude,
      `${excluded}${excluded === "" || excluded.endsWith("\n") ? "" : "\n"}/refs\n`,
    );
  }
  const link = path.join(project.root, "refs");
  const entries = yield* fs.readDirectory(project.root);
  if (!entries.includes("refs")) yield* fs.symlink(project.refs, link);
  const target = yield* fs.readLink(link).pipe(
    Effect.mapError(
      () =>
        new RefError({
          message: `${link} must link to ${project.refs}; move it aside, then sync again`,
        }),
    ),
  );
  if (path.resolve(project.root, target) !== project.refs)
    return yield* new RefError({
      message: `${link} points elsewhere; expected ${project.refs}`,
    });
});

const inspect = Effect.fn("Project.inspect")(function* (
  refs: string,
  reference: Reference,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = path.join(refs, reference);
  const file = path.join(directory, ".ref.json");
  const found: Found = (yield* fs.exists(file))
    ? {
        _tag: "Snapshot",
        snapshot: yield* decode(Snapshot, yield* fs.readFileString(file), file),
      }
    : (yield* fs.exists(directory))
      ? { _tag: "Unmanaged" }
      : { _tag: "Missing" };
  return found;
});

const otherPins = Effect.fn("Project.otherPins")(function* (
  root: string,
  reference: Reference,
) {
  const output = yield* Process.run(root, "git", [
    "worktree",
    "list",
    "--porcelain",
    "-z",
  ]);
  const pins = yield* Effect.forEach(
    output
      .split("\0")
      .filter((line) => line.startsWith("worktree "))
      .map((line) => line.slice("worktree ".length))
      .filter((directory) => directory !== root),
    (directory) =>
      version(directory, reference).pipe(
        Effect.map((version) => ({ directory, version })),
        Effect.option,
      ),
  );
  return pins.flatMap(Option.toArray);
});

const download = Effect.fn("Project.download")(function* (
  project: Checkout,
  reference: Reference,
  want: Want,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const destination = path.join(project.refs, reference);
  const tag = tagRef(reference, want.version);
  const commit = yield* Process.run(project.root, "git", [
    "ls-remote",
    `https://github.com/${want.repository}.git`,
    tag,
    `${tag}^{}`,
  ]).pipe(
    Effect.flatMap((output) => {
      const lines = output.split("\n");
      const resolved =
        lines.find((line) => line.endsWith(`${tag}^{}`)) ??
        lines.find((line) => line.endsWith(`\t${tag}`));
      return decode(
        Commit,
        resolved?.split("\t")[0] ?? "",
        `upstream tag ${tag}`,
      );
    }),
  );
  yield* Effect.scoped(
    Effect.gen(function* () {
      const staging = yield* fs.makeTempDirectoryScoped({
        directory: project.refs,
        prefix: `.${reference}-`,
      });
      const archive = path.join(staging, "source.tar.gz");
      const contents = path.join(staging, "contents");
      const backup = path.join(staging, "previous");
      yield* fs.makeDirectory(contents);
      yield* Process.run(project.root, "curl", [
        "-fsSL",
        `https://codeload.github.com/${want.repository}/tar.gz/${commit}`,
        "-o",
        archive,
      ]);
      yield* Process.run(project.root, "tar", [
        "-xzf",
        archive,
        "-C",
        contents,
        "--strip-components=1",
      ]);
      yield* fs.writeFileString(
        path.join(contents, ".ref.json"),
        `${yield* Schema.encodeEffect(Snapshot)({
          repository: want.repository,
          version: want.version,
          commit,
          fetchedAt: DateTime.formatIso(yield* DateTime.now),
        })}\n`,
      );
      yield* Effect.uninterruptible(
        Effect.gen(function* () {
          const previous = yield* fs.exists(destination);
          if (previous) yield* fs.rename(destination, backup);
          yield* fs
            .rename(contents, destination)
            .pipe(
              Effect.onError(() =>
                previous
                  ? fs.rename(backup, destination).pipe(Effect.orDie)
                  : Effect.void,
              ),
            );
        }),
      );
    }),
  );
});

const want = (root: string, reference: Reference) =>
  version(root, reference).pipe(
    Effect.map((version): Want => ({
      repository: sources[reference].repository,
      version,
    })),
  );

const report = Effect.fn("Project.report")(function* (
  project: Checkout,
  reference: Reference,
) {
  const wanted = yield* want(project.root, reference);
  return describe(reference, yield* inspect(project.refs, reference), wanted);
});

export const status = Effect.fn("Project.status")(function* (
  directory: string,
  reference: Reference = "effect",
) {
  return yield* report(yield* checkout(directory), reference);
});

const syncReference = Effect.fn("Project.syncReference")(function* (
  project: Checkout,
  reference: Reference,
  wanted: Want,
) {
  const path = yield* Path.Path;
  const found = yield* inspect(project.refs, reference);
  const others =
    found._tag === "Snapshot" && found.snapshot.version !== wanted.version
      ? yield* otherPins(project.root, reference)
      : [];
  return yield* Match.valueTags(decide(found, wanted, others), {
    Reuse: () => Effect.succeed(describe(reference, found, wanted)),
    Refuse: ({ reason }) =>
      Effect.fail(
        new RefError({
          message: Match.valueTags(reason, {
            Unmanaged: () =>
              `${path.join(project.refs, reference)} is unmanaged; refusing to replace it`,
            PinnedElsewhere: ({ directory, version }) =>
              `${directory} pins ${reference} ${version}; refusing to replace the shared snapshot it uses`,
          }),
        }),
      ),
    Download: () =>
      download(project, reference, wanted).pipe(
        Effect.andThen(inspect(project.refs, reference)),
        Effect.map((found) => describe(reference, found, wanted)),
      ),
  });
});

const withWorktreeLock = <A, E, R>(refs: string, use: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const lock = path.join(refs, ".sync-lock");
    return yield* Effect.acquireUseRelease(
      fs.makeDirectory(lock).pipe(
        Effect.mapError((error) =>
          error.reason._tag === "AlreadyExists"
            ? new RefError({
                message: `Cannot acquire ${lock}; another sync may be running. If a previous process crashed, remove this directory before retrying.`,
              })
            : error,
        ),
      ),
      () => use,
      () => fs.remove(lock, { recursive: true }).pipe(Effect.orDie),
    );
  });

export const sync = Effect.fn("Project.sync")(function* (
  directory: string,
  reference: Reference = "effect",
) {
  const project = yield* checkout(directory);
  const wanted = yield* want(project.root, reference);
  yield* init(project);
  return yield* withWorktreeLock(
    project.refs,
    syncReference(project, reference, wanted),
  );
});

const matching = Effect.fn("Project.matching")(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = path.join(root, "package.json");
  const manifest = yield* decode(
    Manifest,
    yield* fs.readFileString(file),
    file,
  );
  return (Object.keys(sources) as Reference[]).filter((reference) =>
    declares(manifest, reference),
  );
});

export const statusAll = Effect.fn("Project.statusAll")(function* (
  directory: string,
) {
  const project = yield* checkout(directory);
  const references = yield* matching(project.root);
  if (references.length === 0)
    return "No supported project dependencies declared";
  return (yield* Effect.forEach(references, (reference) =>
    report(project, reference).pipe(
      Effect.catchTag("RefError", (error) =>
        Effect.succeed(`${reference}: ${error.message}`),
      ),
    ),
  )).join("\n");
});

export const syncAll = Effect.fn("Project.syncAll")(function* (
  directory: string,
) {
  const project = yield* checkout(directory);
  const references = yield* matching(project.root);
  const wants = yield* Effect.forEach(references, (reference) =>
    want(project.root, reference).pipe(
      Effect.map((wanted) => [reference, wanted] as const),
    ),
  );
  yield* init(project);
  if (references.length === 0)
    return "No supported project dependencies declared; refs initialized";
  return (yield* Effect.forEach(wants, ([reference, wanted]) =>
    withWorktreeLock(project.refs, syncReference(project, reference, wanted)),
  )).join("\n");
});
