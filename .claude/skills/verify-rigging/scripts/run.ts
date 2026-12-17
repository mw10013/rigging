import * as path from "node:path";
import process from "node:process";

import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as ChildProcess from "effect/process/ChildProcess";
import * as Runtime from "effect/Runtime";
import * as Schema from "effect/Schema";

import { capture } from "#rigging/core/child-process.ts";

/** The skill's folder: `bin/` holds the failing `gh`, `fixtures/` the scratch app and repository. */
export const SKILL = path.join(import.meta.dirname, "..");
export const ROOT = path.join(SKILL, "../../..");
export const RUNS = path.join(ROOT, ".test-results/verify-rigging");
const CURRENT = path.join(RUNS, "current");
const RECORD = /(?:^|\/)\.rigging\/servers\/[^/]+\/record\.json$/u;

export const Build = Schema.Union([
  Schema.TaggedStruct("Source", {}),
  Schema.TaggedStruct("Tarball", { file: Schema.String }),
]);
export type Build = typeof Build.Type;

export const RunFile = Schema.fromJsonString(
  Schema.Struct({ stamp: Schema.String, commit: Schema.String, build: Build }),
);
export type Run = typeof RunFile.Type;

export class NoRunError extends Data.TaggedError("NoRunError")<{
  readonly stamp: string;
}> {
  readonly [Runtime.errorReported] = false;
  override get message() {
    return this.stamp === ""
      ? `no verification run in ${RUNS}; start one with doctor.ts --new`
      : `no verification run ${this.stamp} in ${RUNS}`;
  }
}

export const runDirectory = (stamp: string) => path.join(RUNS, stamp);
export const scratchOf = (run: Run) =>
  path.join(runDirectory(run.stamp), "scratch");
export const evidenceOf = (run: Run) =>
  path.join(runDirectory(run.stamp), "evidence");

export const saveRun = Effect.fnUntraced(function* (run: Run) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs.writeFileString(
    path.join(runDirectory(run.stamp), "run.json"),
    `${yield* Schema.encodeEffect(RunFile)(run)}\n`,
  );
  yield* fs.writeFileString(CURRENT, `${run.stamp}\n`);
});

/** The run named by `stamp`, or the one `doctor.ts --new` began last. */
export const loadRun = Effect.fnUntraced(function* (stamp?: string) {
  const fs = yield* FileSystem.FileSystem;
  const chosen =
    stamp ??
    (yield* fs
      .readFileString(CURRENT)
      .pipe(Effect.orElseSucceed(() => ""))).trim();
  if (chosen === "") return yield* new NoRunError({ stamp: "" });
  const text = yield* fs
    .readFileString(path.join(runDirectory(chosen), "run.json"))
    .pipe(Effect.mapError(() => new NoRunError({ stamp: chosen })));
  return yield* Schema.decodeEffect(RunFile)(text);
});

/** How the run invokes `rigging`: this checkout's source through `vpx`, or the packed tarball. */
export const riggingOf = (run: Run): readonly string[] =>
  run.build._tag === "Source"
    ? ["vpx", path.join(ROOT, "src/bin/rigging.ts")]
    : ["vp", "dlx", "-s", "--package", `file:${run.build.file}`, "rigging"];

/**
 * Every command the run drives gets this environment: worktrees and downloads land in scratch,
 * and `bin/gh` comes first on `PATH`, so `worktree remove` never reaches GitHub as the user;
 * it logs each call it refused to `$RUN/evidence/gh-calls.log`.
 */
export const environmentOf = (run: Run) => ({
  WT_ROOT: path.join(scratchOf(run), "worktrees"),
  XDG_CACHE_HOME: path.join(scratchOf(run), "cache"),
  VERIFY_RIGGING_GH_LOG: path.join(evidenceOf(run), "gh-calls.log"),
  PATH: [path.join(SKILL, "bin"), process.env.PATH ?? ""].join(path.delimiter),
});

export interface Recorded {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

/**
 * Runs `argv` in `cwd` and writes `<file>.json` (argv, cwd, environment), `.out`, `.err` and
 * `.exit`. A leading `rigging` runs the run's build. A program that cannot start records exit 127.
 */
export const record = Effect.fnUntraced(function* (
  run: Run,
  file: string,
  cwd: string,
  argv: readonly string[],
  env: Readonly<Record<string, string>> = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const [program = "", ...args] =
    argv[0] === "rigging" ? [...riggingOf(run), ...argv.slice(1)] : argv;
  const environment = { ...environmentOf(run), ...env };
  yield* fs.makeDirectory(path.dirname(file), { recursive: true });
  yield* fs.writeFileString(
    `${file}.json`,
    `${JSON.stringify({ argv, ran: [program, ...args], cwd, env: environment }, null, 2)}\n`,
  );
  const result: Recorded = yield* capture(
    ChildProcess.make(program, args, {
      cwd,
      stdin: "ignore",
      extendEnv: true,
      env: environment,
    }),
  ).pipe(
    Effect.catch((error) =>
      Effect.succeed({
        exitCode: 127,
        stdout: "",
        stderr: `${error.message}\n`,
      }),
    ),
  );
  yield* fs.writeFileString(`${file}.out`, result.stdout);
  yield* fs.writeFileString(`${file}.err`, result.stderr);
  yield* fs.writeFileString(`${file}.exit`, `${String(result.exitCode)}\n`);
  return result;
});

/** Every `.rigging/servers/<name>/record.json` under `directory`: a server some run left running. */
export const recordsUnder = Effect.fnUntraced(function* (directory: string) {
  const fs = yield* FileSystem.FileSystem;
  if (!(yield* fs.exists(directory))) return [];
  return (yield* fs.readDirectory(directory, { recursive: true }))
    .filter((entry) => RECORD.test(entry))
    .map((entry) => path.join(directory, entry));
});
