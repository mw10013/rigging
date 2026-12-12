import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as M4lDocs from "./m4l-docs.ts";
import * as Process from "./process.ts";
import * as ReaperDocs from "./reaper-docs.ts";

class SharedRefError extends Schema.TaggedError<SharedRefError>()(
  "SharedRefError",
  {
    message: Schema.String,
  },
) {}

/** Shared sources live beside tools, independent of the current project. */
export const directory = Effect.gen(function* () {
  const path = yield* Path.Path;
  const file = yield* path.fromFileUrl(new URL(import.meta.url));
  return path.resolve(path.dirname(file), "../../..");
});

/** Stage archives before replacing disposable reading copies. */
const replace = Effect.fn("Shared.replace")(function* <A, E, R>(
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
      return yield* new SharedRefError({
        message: `${destination} is a symlink; refusing to replace it`,
      });
    if ((yield* fs.stat(destination)).type !== "Directory")
      return yield* new SharedRefError({
        message: `${destination} is not a directory; refusing to replace it`,
      });
    if ((yield* fs.readDirectory(destination)).includes(".git"))
      return yield* new SharedRefError({
        message: `${destination} is a Git checkout; refusing to replace it`,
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
    Effect.fn("Shared.download")(function* (contents: string) {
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

export const m4lDocsStatus = (root: string) => presence(root, "m4l-docs");
export const m4lDocsSync = (root: string) =>
  replace(root, "m4l-docs", M4lDocs.downloadInto).pipe(
    Effect.map(
      (destination) =>
        `m4l-docs: downloaded Max for Live docs (${destination})`,
    ),
  );

export const reaperDocsStatus = (root: string) => presence(root, "reaper-docs");
export const reaperDocsSync = (root: string) =>
  replace(root, "reaper-docs", ReaperDocs.downloadInto).pipe(
    Effect.map(
      (destination) =>
        `reaper-docs: downloaded REAPER API, SDK, guides and community docs (${destination})`,
    ),
  );

const presence = Effect.fn("Shared.presence")(function* (
  root: string,
  name: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const destination = path.join(path.resolve(root), name);
  return `${name}: ${(yield* fs.exists(destination)) ? "present" : "missing"} (${destination})`;
});

export const chromeDevtoolsStatus = (root: string) =>
  presence(root, "chrome-devtools");
export const t3Status = (root: string) => presence(root, "t3code");

const installedVersionSync = Effect.fn("Shared.installedVersionSync")(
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
          new SharedRefError({
            message: `Cannot read the installed ${name} version`,
          }),
      ),
    );
    const version = yield* Schema.decodeUnknownEffect(
      Schema.String.check(
        Schema.isPattern(
          /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/u,
        ),
      ),
    )(output).pipe(
      Effect.mapError(
        () =>
          new SharedRefError({
            message: `Could not parse the installed ${name} version`,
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

export const chromeDevtoolsSync = (root: string) =>
  installedVersionSync(
    root,
    "chrome-devtools",
    "chrome-devtools",
    ["--version"],
    "ChromeDevTools/chrome-devtools-mcp",
    "chrome-devtools-mcp-v",
  );

/** `t3 --version` prints e.g. `t3 v0.1.12-nightly.20261124.5204`. */
export const t3Version = (output: string) =>
  /^t3 v(?<version>\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)$/u.exec(
    output,
  )?.groups?.version;

export const t3Sync = Effect.fn("Shared.t3Sync")(function* (root: string) {
  const output = yield* Process.run(".", "t3", ["--version"]).pipe(
    Effect.mapError(
      () =>
        new SharedRefError({
          message:
            "Cannot read the installed T3 Code version; ensure `t3 --version` works on your PATH",
        }),
    ),
  );
  const version = t3Version(output);
  if (version === undefined)
    return yield* new SharedRefError({
      message: "Could not parse the version reported by `t3 --version`",
    });
  const destination = yield* download(
    root,
    "t3code",
    `https://codeload.github.com/pingdotgg/t3code/tar.gz/refs/tags/v${version}`,
  );
  return `t3code: downloaded ${version} (${destination})`;
});

export const hledgerStatus = (root: string) => presence(root, "hledger");

/** `hledger --version` prints e.g. `hledger 1.52.4, mac-aarch64` or `hledger 2.0, mac-aarch64`. */
export const hledgerVersion = (output: string) =>
  /^hledger (?<version>\d+\.\d+(?:\.\d+)*)(?:[,\s]|$)/u.exec(output)?.groups
    ?.version;

export const hledgerSync = Effect.fn("Shared.hledgerSync")(function* (
  root: string,
) {
  const output = yield* Process.run(".", "hledger", ["--version"]).pipe(
    Effect.mapError(
      () =>
        new SharedRefError({
          message:
            "Cannot read the installed hledger version; ensure `hledger --version` works on your PATH",
        }),
    ),
  );
  const version = hledgerVersion(output);
  if (version === undefined)
    return yield* new SharedRefError({
      message: "Could not parse the version reported by `hledger --version`",
    });
  const destination = yield* download(
    root,
    "hledger",
    `https://codeload.github.com/simonmichael/hledger/tar.gz/refs/tags/${version}`,
  );
  return `hledger: downloaded ${version} (${destination})`;
});

export const cloudflareStatus = (root: string) =>
  presence(root, "cloudflare-docs");

export const cloudflareCliStatus = (root: string) =>
  presence(root, "cloudflare-cli");

export const cloudflareCliSync = Effect.fn("Shared.cloudflareCliSync")(
  function* (root: string) {
    const output = yield* Process.run(".", "cf", ["--version"]).pipe(
      Effect.mapError(
        () =>
          new SharedRefError({
            message: "Cannot read the installed CF version",
          }),
      ),
    );
    const version = yield* Schema.decodeUnknownEffect(
      Schema.String.check(
        Schema.isPattern(
          /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/u,
        ),
      ),
    )(output).pipe(
      Effect.mapError(
        () =>
          new SharedRefError({
            message: "Could not parse the version reported by `cf --version`",
          }),
      ),
    );
    const destination = yield* download(
      root,
      "cloudflare-cli",
      `https://codeload.github.com/cloudflare/cf/tar.gz/refs/tags/cf@${version}`,
    );
    return `cloudflare-cli: downloaded ${version} (${destination})`;
  },
);

export const cloudflareSync = Effect.fn("Shared.cloudflareSync")(function* (
  root: string,
) {
  const destination = yield* download(
    root,
    "cloudflare-docs",
    "https://codeload.github.com/cloudflare/cloudflare-docs/tar.gz/refs/heads/production",
  );
  return `cloudflare-docs: downloaded production (${destination})`;
});

export const cursorPluginsStatus = (root: string) =>
  presence(root, "cursor-plugins");

export const cursorPluginsSync = Effect.fn("Shared.cursorPluginsSync")(
  function* (root: string) {
    const destination = yield* download(
      root,
      "cursor-plugins",
      "https://codeload.github.com/cursor/plugins/tar.gz/refs/heads/main",
    );
    return `cursor-plugins: downloaded main (${destination})`;
  },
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
export type Tool = keyof typeof TOOLCHAIN_REPOSITORIES;

export const toolchainStatus = (root: string, tool: Tool) =>
  presence(root, tool);

export const toolchainSync = Effect.fn("Shared.toolchainSync")(function* (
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
    return yield* new SharedRefError({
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
        new SharedRefError({
          message: "Cannot decode `vp toolchain --global --json`",
        }),
    ),
  );
  const candidate =
    tool === "vite-plus"
      ? toolchain.source.vitePlusVersion
      : toolchain.nodes.find((node) => node.id === tool)?.version;
  const version = yield* Schema.decodeUnknownEffect(
    Schema.String.check(
      Schema.isPattern(
        /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/u,
      ),
    ),
  )(candidate).pipe(
    Effect.mapError(
      () =>
        new SharedRefError({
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
