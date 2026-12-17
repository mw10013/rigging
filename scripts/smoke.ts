import * as path from "node:path";
import process from "node:process";

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";

import { OUTPUT, readWorkspace, ROOT } from "./build.ts";
import { run, stream } from "./process.ts";

const decodeFixture = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.StructWithRest(
      Schema.Struct({
        devDependencies: Schema.Record(Schema.String, Schema.String),
      }),
      [Schema.Record(Schema.String, Schema.Unknown)],
    ),
  ),
);
const FIXTURE = path.join(ROOT, "fixtures/local");
const SKIPPED = new Set(["node_modules", ".test-results", ".rigging"]);

/**
 * `PATH` without the workspace's directories, so the app runs only what it installed: `vp run`
 * puts the workspace's `node_modules/.bin`, and its source-linked `rigging`, on `PATH`.
 */
const APP_ENV = {
  PATH: (process.env.PATH ?? "")
    .split(path.delimiter)
    .filter((entry) => !entry.startsWith(`${ROOT}${path.sep}`))
    .join(path.delimiter),
};

const pack = Effect.fn("Smoke.pack")(function* (scratch: string) {
  yield* stream(ROOT, "vp", ["run", "build"]);
  const packed = yield* run(ROOT, "npm", [
    "pack",
    OUTPUT,
    "--pack-destination",
    scratch,
  ]);
  return path.join(scratch, packed.trim().split("\n").at(-1) ?? "");
});

const decodeWorktrees = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      worktree: Schema.Literal(1),
      worktrees: Schema.Tuple([Schema.Struct({ main: Schema.Literal(true) })]),
    }),
  ),
);

/** `vp dlx` installs required peers only, so the bin must load with nothing else beside it. */
const inEmptyRepository = Effect.fn("Smoke.inEmptyRepository")(function* (
  scratch: string,
  tarball: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const repository = path.join(scratch, "empty");
  const dlx = ["dlx", "-s", "--package", `file:${tarball}`, "rigging"];
  const vp = path.join(ROOT, "node_modules/.bin/vp");
  yield* fs.makeDirectory(repository);
  yield* run(repository, "git", ["init", "--quiet"]);
  yield* stream(repository, vp, dlx, APP_ENV);
  yield* decodeWorktrees(
    yield* run(repository, vp, [...dlx, "worktree", "list", "--json"], APP_ENV),
  );
});

const inApp = Effect.fn("Smoke.inApp")(function* (
  scratch: string,
  tarball: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const app = path.join(scratch, "local");
  yield* fs.makeDirectory(app);
  for (const entry of yield* fs.readDirectory(FIXTURE))
    if (!SKIPPED.has(entry))
      yield* fs.copy(path.join(FIXTURE, entry), path.join(app, entry));
  yield* fs.copyFile(
    path.join(ROOT, "pnpm-workspace.yaml"),
    path.join(app, "pnpm-workspace.yaml"),
  );
  const file = path.join(app, "package.json");
  const manifest = yield* decodeFixture(yield* fs.readFileString(file));
  const { packageManager } = yield* readWorkspace;
  const devDependencies = {
    ...manifest.devDependencies,
    "@mw10013/rigging": `file:${tarball}`,
  };
  yield* fs.writeFileString(
    file,
    `${JSON.stringify({ ...manifest, devDependencies, packageManager }, null, 2)}\n`,
  );
  yield* stream(
    app,
    path.join(ROOT, "node_modules/.bin/vp"),
    ["install"],
    APP_ENV,
  );
  const vp = path.join(app, "node_modules/.bin/vp");
  const inCopy = (args: readonly string[]) => stream(app, vp, args, APP_ENV);
  yield* inCopy(["exec", "playwright", "install", "chromium"]);
  yield* inCopy(["run", "test"]);
  yield* inCopy(["run", "test:e2e"]).pipe(
    Effect.ensuring(Effect.ignore(inCopy(["run", "e2e:stop"]))),
  );
});

const smoke = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const scratch = yield* fs.makeTempDirectory({ prefix: "rigging-smoke-" });
  const tarball = yield* Effect.gen(function* () {
    const packed = yield* pack(scratch);
    yield* inEmptyRepository(scratch, packed);
    yield* inApp(scratch, packed);
    return path.basename(packed);
  }).pipe(
    Effect.tapError(() =>
      Console.error(`smoke: failed; ${scratch} keeps the app and its results`),
    ),
  );
  yield* fs.remove(scratch, { recursive: true });
  yield* Console.error(
    `smoke: ${tarball} passed in an empty repository and in an app`,
  );
});

smoke.pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain);
