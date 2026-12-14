import * as Config from "effect/Config";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Schema from "effect/Schema";

import * as Lock from "./lock.ts";
import * as Process from "./process.ts";
import type { ReaperDocsError } from "./reaper-docs.ts";

class GlobalRefError extends Schema.TaggedError<GlobalRefError>()(
  "GlobalRefError",
  {
    message: Schema.String,
  },
) {}

const Settings = Schema.fromJsonString(
  Schema.Struct({ directory: Schema.String }),
);

export const settingsFile = Effect.gen(function* () {
  const path = yield* Path.Path;
  const xdg = yield* Config.option(Config.String("XDG_CONFIG_HOME"));
  const base = yield* Option.match(
    Option.filter(xdg, (value) => value !== ""),
    {
      onSome: Effect.succeed,
      onNone: () =>
        Config.String("HOME").pipe(
          Effect.map((home) => path.join(home, ".config")),
        ),
    },
  );
  return path.join(base, "rigging", "refs.json");
});

export const directory = Effect.fn("Global.directory")(function* (
  flag: Option.Option<string>,
) {
  const path = yield* Path.Path;
  if (Option.isSome(flag)) return path.resolve(flag.value);
  const fs = yield* FileSystem.FileSystem;
  const file = yield* settingsFile;
  if (!(yield* fs.exists(file)))
    return yield* new GlobalRefError({
      message: `No global refs directory: pass --directory <path>, or save {"directory": "<absolute path>"} in ${file}`,
    });
  const settings = yield* Schema.decodeEffect(Settings)(
    yield* fs.readFileString(file),
  ).pipe(
    Effect.mapError(
      () =>
        new GlobalRefError({
          message: `Invalid ${file}: expected {"directory": "<absolute path>"}`,
        }),
    ),
  );
  if (!path.isAbsolute(settings.directory))
    return yield* new GlobalRefError({
      message: `${file}: directory must be an absolute path, got ${settings.directory}`,
    });
  return settings.directory;
});

const MARKER = ".ref.json";

export type Entry =
  | { readonly _tag: "Absent" }
  | { readonly _tag: "Symlink" }
  | { readonly _tag: "File" }
  | { readonly _tag: "Directory"; readonly entries: readonly string[] };

export type Classification =
  | { readonly _tag: "Missing" }
  | { readonly _tag: "Managed" }
  | { readonly _tag: "Unmanaged"; readonly reason: string };

const unmanaged = (reason: string): Classification => ({
  _tag: "Unmanaged",
  reason,
});

export const classification = (entry: Entry): Classification =>
  Match.valueTags(entry, {
    Absent: (): Classification => ({ _tag: "Missing" }),
    Symlink: () => unmanaged("is a symlink"),
    File: () => unmanaged("is not a directory"),
    Directory: ({ entries }): Classification =>
      entries.includes(".git")
        ? unmanaged("is a Git checkout")
        : entries.includes(MARKER)
          ? { _tag: "Managed" }
          : unmanaged(`has no ${MARKER}, so rigging did not make it`),
  });

const entryAt = Effect.fn("Global.entryAt")(function* (destination: string) {
  const fs = yield* FileSystem.FileSystem;
  const entry: Entry = Option.isSome(
    yield* fs.readLink(destination).pipe(Effect.option),
  )
    ? { _tag: "Symlink" }
    : (yield* fs.exists(destination))
      ? (yield* fs.stat(destination)).type === "Directory"
        ? { _tag: "Directory", entries: yield* fs.readDirectory(destination) }
        : { _tag: "File" }
      : { _tag: "Absent" };
  return entry;
});

const classify = (destination: string) =>
  Effect.map(entryAt(destination), classification);

const replace = Effect.fn("Global.replace")(function* <A, E, R>(
  root: string,
  name: string,
  fill: (contents: string) => Effect.Effect<A, E, R>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.makeDirectory(root, { recursive: true });
  const directory = yield* fs.realPath(root);
  const destination = path.join(directory, name);
  yield* Lock.exclusive(
    directory,
    names,
    Effect.gen(function* () {
      const found = yield* classify(destination);
      if (found._tag === "Unmanaged")
        return yield* new GlobalRefError({
          message: `${destination} ${found.reason}; refusing to replace it. Move it aside, then sync again`,
        });
      const staging = yield* Lock.staging(directory, name);
      const contents = path.join(staging, "contents");
      const previous = path.join(staging, "previous");
      yield* fs.makeDirectory(contents);
      yield* fill(contents);
      yield* fs.writeFileString(
        path.join(contents, MARKER),
        `${JSON.stringify({ reference: name, fetchedAt: DateTime.formatIso(yield* DateTime.now) }, null, 2)}\n`,
      );
      yield* Effect.uninterruptible(
        Effect.gen(function* () {
          const now = yield* classify(destination);
          if (now._tag === "Unmanaged")
            return yield* new GlobalRefError({
              message: `${destination} ${now.reason}; it appeared during the sync, so it was left alone`,
            });
          const exists = now._tag === "Managed";
          if (exists) yield* fs.rename(destination, previous);
          yield* fs
            .rename(contents, destination)
            .pipe(
              Effect.onError(() =>
                exists
                  ? fs.rename(previous, destination).pipe(Effect.orDie)
                  : Effect.void,
              ),
            );
        }),
      );
    }).pipe(Effect.scoped),
  );
  return destination;
});

const download = (root: string, name: string, url: string) =>
  replace(
    root,
    name,
    Effect.fn("Global.download")(function* (contents: string) {
      const fs = yield* FileSystem.FileSystem;
      const archive = yield* fs.makeTempFileScoped();
      yield* Process.run(root, "curl", ["-fsSL", url, "-o", archive]);
      yield* Process.run(root, "tar", [
        "-xzf",
        archive,
        "-C",
        contents,
        "--strip-components=1",
      ]);
    }),
  );

const reaperDocsSync = (root: string) =>
  Effect.tryPromise({
    try: () => import("./reaper-docs.ts"),
    catch: (cause) =>
      new GlobalRefError({
        message:
          cause instanceof Error &&
          "code" in cause &&
          cause.code === "ERR_MODULE_NOT_FOUND" &&
          /linkedom|turndown/u.test(cause.message)
            ? "reaper-docs needs linkedom and turndown; add them to the project with `vp add -D linkedom turndown`"
            : `Cannot load the reaper-docs converter: ${String(cause)}`,
      }),
  }).pipe(
    Effect.flatMap((ReaperDocs) =>
      replace(root, "reaper-docs", ReaperDocs.downloadInto),
    ),
    Effect.map(
      (destination) =>
        `reaper-docs: downloaded REAPER API, SDK, guides and community docs (${destination})`,
    ),
  );

const VERSION = Schema.String.check(
  Schema.isPattern(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/u),
);

const installedVersionSync = Effect.fn("Global.installedVersionSync")(
  function* (
    root: string,
    name: string,
    executable: string,
    args: readonly string[],
    repository: string,
    tagPrefix: string,
  ) {
    const output = yield* Process.run(".", executable, args).pipe(
      Effect.mapError(
        () =>
          new GlobalRefError({
            message: `Cannot read the installed ${name} version; ensure \`${executable} ${args.join(" ")}\` works on your PATH`,
          }),
      ),
    );
    const version = yield* Schema.decodeUnknownEffect(VERSION)(output).pipe(
      Effect.mapError(
        () =>
          new GlobalRefError({
            message: `Could not parse the version reported by \`${executable} ${args.join(" ")}\``,
          }),
      ),
    );
    const destination = yield* download(
      root,
      name,
      `https://codeload.github.com/${repository}/tar.gz/refs/tags/${tagPrefix}${version}`,
    );
    return `${name}: downloaded ${version} (${destination})`;
  },
);

export const t3Version = (output: string) =>
  /^t3 v(?<version>\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)$/u.exec(
    output,
  )?.groups?.version;

const t3Sync = Effect.fn("Global.t3Sync")(function* (root: string) {
  const output = yield* Process.run(".", "t3", ["--version"]).pipe(
    Effect.mapError(
      () =>
        new GlobalRefError({
          message:
            "Cannot read the installed T3 Code version; ensure `t3 --version` works on your PATH",
        }),
    ),
  );
  const version = t3Version(output);
  if (version === undefined)
    return yield* new GlobalRefError({
      message: "Could not parse the version reported by `t3 --version`",
    });
  const destination = yield* download(
    root,
    "t3code",
    `https://codeload.github.com/pingdotgg/t3code/tar.gz/refs/tags/v${version}`,
  );
  return `t3code: downloaded ${version} (${destination})`;
});

export const hledgerVersion = (output: string) =>
  /^hledger (?<version>\d+\.\d+(?:\.\d+)*)(?:[,\s]|$)/u.exec(output)?.groups
    ?.version;

const hledgerSync = Effect.fn("Global.hledgerSync")(function* (root: string) {
  const output = yield* Process.run(".", "hledger", ["--version"]).pipe(
    Effect.mapError(
      () =>
        new GlobalRefError({
          message:
            "Cannot read the installed hledger version; ensure `hledger --version` works on your PATH",
        }),
    ),
  );
  const version = hledgerVersion(output);
  if (version === undefined)
    return yield* new GlobalRefError({
      message: "Could not parse the version reported by `hledger --version`",
    });
  const destination = yield* download(
    root,
    "hledger",
    `https://codeload.github.com/simonmichael/hledger/tar.gz/refs/tags/${version}`,
  );
  return `hledger: downloaded ${version} (${destination})`;
});

const branchSync = (
  root: string,
  name: string,
  repository: string,
  branch: string,
) =>
  download(
    root,
    name,
    `https://codeload.github.com/${repository}/tar.gz/refs/heads/${branch}`,
  ).pipe(
    Effect.map(
      (destination) => `${name}: downloaded ${branch} (${destination})`,
    ),
  );

const Toolchain = Schema.fromJsonString(
  Schema.Struct({
    schemaVersion: Schema.Literal(1),
    source: Schema.Struct({
      scope: Schema.Literal("global"),
      vitePlusVersion: Schema.String,
    }),
    nodes: Schema.Array(
      Schema.Struct({
        id: Schema.String,
        version: Schema.optional(Schema.String),
      }),
    ),
  }),
);
const TOOLCHAIN_REPOSITORIES = {
  "vite-plus": "voidzero-dev/vite-plus",
  vite: "vitejs/vite",
  vitest: "vitest-dev/vitest",
} as const;
type Tool = keyof typeof TOOLCHAIN_REPOSITORIES;

const toolchainSync = Effect.fn("Global.toolchainSync")(function* (
  root: string,
  tool: Tool,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  // vpx prepends project binaries; locate vp outside node_modules to reach the global CLI.
  const entries = (yield* Config.String("PATH")).split(
    path.sep === "\\" ? ";" : ":",
  );
  const candidates = yield* Effect.filter(entries, (entry) =>
    !path.isAbsolute(entry) || entry.split(/[\\/]/u).includes("node_modules")
      ? Effect.succeed(false)
      : fs.exists(path.join(entry, path.sep === "\\" ? "vp.exe" : "vp")),
  );
  const entry = candidates[0];
  if (entry === undefined)
    return yield* new GlobalRefError({
      message: "Global vp CLI was not found on PATH",
    });
  const executable = path.join(entry, path.sep === "\\" ? "vp.exe" : "vp");
  const output = yield* Process.run(".", executable, [
    "toolchain",
    "--global",
    "--json",
  ]);
  const toolchain = yield* Schema.decodeUnknownEffect(Toolchain)(output).pipe(
    Effect.mapError(
      () =>
        new GlobalRefError({
          message: "Cannot decode `vp toolchain --global --json`",
        }),
    ),
  );
  const candidate =
    tool === "vite-plus"
      ? toolchain.source.vitePlusVersion
      : toolchain.nodes.find((node) => node.id === tool)?.version;
  const version = yield* Schema.decodeUnknownEffect(VERSION)(candidate).pipe(
    Effect.mapError(
      () =>
        new GlobalRefError({
          message: `Global Vite+ did not report a release version for ${tool}`,
        }),
    ),
  );
  const destination = yield* download(
    root,
    tool,
    `https://codeload.github.com/${TOOLCHAIN_REPOSITORIES[tool]}/tar.gz/refs/tags/v${version}`,
  );
  return `${tool}: downloaded ${version} from global Vite+ toolchain (${destination})`;
});

export const names = [
  "cloudflare-docs",
  "cloudflare-cli",
  "chrome-devtools",
  "t3code",
  "cursor-plugins",
  "executor",
  "reaper-docs",
  "hledger",
  "vite-plus",
  "vite",
  "vitest",
] as const;
export type GlobalName = (typeof names)[number];

type SyncError =
  | GlobalRefError
  | Process.ProcessError
  | Lock.SyncInProgressError
  | ReaperDocsError
  | PlatformError.PlatformError
  | Config.ConfigError;

const syncs: Record<
  GlobalName,
  (
    root: string,
  ) => Effect.Effect<
    string,
    SyncError,
    FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
  >
> = {
  "cloudflare-docs": (root: string) =>
    branchSync(
      root,
      "cloudflare-docs",
      "cloudflare/cloudflare-docs",
      "production",
    ),
  "cloudflare-cli": (root: string) =>
    installedVersionSync(
      root,
      "cloudflare-cli",
      "cf",
      ["--version"],
      "cloudflare/cf",
      "cf@",
    ),
  "chrome-devtools": (root: string) =>
    installedVersionSync(
      root,
      "chrome-devtools",
      "chrome-devtools",
      ["--version"],
      "ChromeDevTools/chrome-devtools-mcp",
      "chrome-devtools-mcp-v",
    ),
  t3code: t3Sync,
  "cursor-plugins": (root: string) =>
    branchSync(root, "cursor-plugins", "cursor/plugins", "main"),
  executor: (root: string) =>
    branchSync(root, "executor", "UsefulSoftwareCo/executor", "v2"),
  "reaper-docs": reaperDocsSync,
  hledger: hledgerSync,
  "vite-plus": (root: string) => toolchainSync(root, "vite-plus"),
  vite: (root: string) => toolchainSync(root, "vite"),
  vitest: (root: string) => toolchainSync(root, "vitest"),
};

export const sync = (root: string, name: GlobalName) => syncs[name](root);

export const status = Effect.fn("Global.status")(function* (
  root: string,
  name: GlobalName,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const resolved = path.resolve(root);
  const destination = path.join(
    (yield* fs.exists(resolved)) ? yield* fs.realPath(resolved) : resolved,
    name,
  );
  const found = yield* classify(destination);
  const state =
    found._tag === "Missing"
      ? "missing"
      : found._tag === "Managed"
        ? "present"
        : `present, unmanaged (${found.reason}; sync refuses to replace it)`;
  return `${name}: ${state} (${destination})`;
});
