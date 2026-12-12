/**
 * Global references: sources shared by every project, in one directory the user chooses.
 * Tool sources match the installed tool's version; docs and branch archives refresh on every
 * sync.
 *
 * @module
 */
import * as Config from "effect/Config";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Schema from "effect/Schema";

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

/** The user's saved settings: `$XDG_CONFIG_HOME/rigging/refs.json`, else `~/.config/rigging/refs.json`. */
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

/** The global directory: `--directory` when given, else the saved setting; never a guess. */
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

/** Marks a directory rigging made, the only kind a sync replaces. */
const MARKER = ".ref.json";

/** Stage archives before replacing disposable reading copies. */
const replace = Effect.fn("Global.replace")(function* <A, E, R>(
  root: string,
  name: string,
  fill: (contents: string) => Effect.Effect<A, E, R>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.makeDirectory(root, { recursive: true });
  const destination = path.join(yield* fs.realPath(root), name);
  if ((yield* fs.readDirectory(path.dirname(destination))).includes(name)) {
    if (Option.isSome(yield* fs.readLink(destination).pipe(Effect.option)))
      return yield* new GlobalRefError({
        message: `${destination} is a symlink; refusing to replace it`,
      });
    if ((yield* fs.stat(destination)).type !== "Directory")
      return yield* new GlobalRefError({
        message: `${destination} is not a directory; refusing to replace it`,
      });
    if (!(yield* fs.readDirectory(destination)).includes(MARKER))
      return yield* new GlobalRefError({
        message: `${destination} has no ${MARKER}, so rigging did not make it; refusing to replace it. Move it aside, then sync again`,
      });
  }
  const staging = yield* fs.makeTempDirectoryScoped({
    directory: root,
    prefix: `.${name}-`,
  });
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
      const exists = yield* fs.exists(destination);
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
  return destination;
}, Effect.scoped);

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

/** linkedom and turndown are optional peers, so the REAPER converter loads only for its own sync. */
const reaperDocsSync = (root: string) =>
  Effect.tryPromise({
    try: () => import("./reaper-docs.ts"),
    catch: () =>
      new GlobalRefError({
        message:
          "reaper-docs needs linkedom and turndown; add them to the project with `vp add -D linkedom turndown`",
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

/** `t3 --version` prints e.g. `t3 v0.1.12-nightly.20261124.5204`. */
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

/** `hledger --version` prints e.g. `hledger 1.52.4, mac-aarch64` or `hledger 2.0, mac-aarch64`. */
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
    entry.split(/[\\/]/u).includes("node_modules")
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

/** The global references, in the order `--all` syncs them. */
export const names = [
  "cloudflare-docs",
  "cloudflare-cli",
  "chrome-devtools",
  "t3code",
  "cursor-plugins",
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
  "reaper-docs": reaperDocsSync,
  hledger: hledgerSync,
  "vite-plus": (root: string) => toolchainSync(root, "vite-plus"),
  vite: (root: string) => toolchainSync(root, "vite"),
  vitest: (root: string) => toolchainSync(root, "vitest"),
};

/** Download `name` into `root`, replacing the previous copy. */
export const sync = (root: string, name: GlobalName) => syncs[name](root);

/** Whether `name` is present under `root`; reads only. */
export const status = Effect.fn("Global.status")(function* (
  root: string,
  name: GlobalName,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const destination = path.join(path.resolve(root), name);
  const state = (yield* fs.exists(destination))
    ? (yield* fs.exists(path.join(destination, MARKER)))
      ? "present"
      : `present, unmanaged (no ${MARKER}; sync refuses to replace it)`
    : "missing";
  return `${name}: ${state} (${destination})`;
});
