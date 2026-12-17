import * as path from "node:path";

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Runtime from "effect/Runtime";

import { run } from "#scripts/process.ts";
import { PASSED, tlc } from "#verification/tlc.ts";

import { CODE_TABLES } from "./conformance.ts";

const HERE = import.meta.dirname;
const ROOT = path.join(HERE, "../..");
const SKILL = ".claude/skills/verify-server-start/SKILL.md";
const COVERED = [
  "src/core/server/server.ts",
  "src/core/server/domain.ts",
  "src/core/server/port.ts",
];
const SYNC_COMMIT = /^\*\*Sync commit: `(?<sync>[0-9a-f]{40})`/mu;

class ModelCheckFailedError extends Data.TaggedError("ModelCheckFailedError")<{
  readonly out: string;
}> {
  readonly [Runtime.errorReported] = false;
  override get message() {
    return `a check failed; TLC's output is in ${this.out}`;
  }
}

class SyncCommitMissingError extends Data.TaggedError(
  "SyncCommitMissingError",
)<{ readonly skill: string }> {
  readonly [Runtime.errorReported] = false;
  override get message() {
    return `no sync commit found in ${this.skill}`;
  }
}

class CoveredCodeChangedError extends Data.TaggedError(
  "CoveredCodeChangedError",
)<{ readonly sync: string }> {
  readonly [Runtime.errorExitCode] = 2;
  readonly [Runtime.errorReported] = false;
  override get message() {
    return `covered code changed since the sync commit ${this.sync}`;
  }
}

const outputDirectory = Effect.fnUntraced(function* () {
  const fs = yield* FileSystem.FileSystem;
  const out = yield* Config.option(Config.String("OUT"));
  if (Option.isNone(out))
    return yield* fs.makeTempDirectory({ prefix: "verify-server-start-" });
  yield* fs.makeDirectory(out.value, { recursive: true });
  return out.value;
});

const check = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const model = yield* Config.withDefault(Config.String("MODEL_DIR"), HERE);
  const out = yield* outputDirectory();
  const work = yield* fs.makeTempDirectoryScoped({
    directory: HERE,
    prefix: ".work.",
  });
  for (const file of yield* fs.readDirectory(model))
    if (/\.(?:tla|cfg)$/u.test(file) && file !== "CodeTables.tla")
      yield* fs.copyFile(path.join(model, file), path.join(work, file));
  yield* fs.writeFileString(path.join(work, "CodeTables.tla"), CODE_TABLES);

  const checkModel = Effect.fnUntraced(function* (
    spec: string,
    config: string,
  ) {
    const output = yield* tlc(path.join(work, spec), path.join(work, config));
    yield* fs.writeFileString(
      path.join(out, `${path.parse(config).name}.out`),
      output,
    );
    return { output, passed: output.includes(PASSED) };
  });

  yield* Console.log(
    "== conformance: the model's StateOf, ListenerOf, ApplyAfter against domain.ts",
  );
  const conformance = yield* checkModel("Conformance.tla", "Conformance.cfg");
  if (conformance.passed) yield* Console.log("ok");
  else {
    const output = conformance.output.split("\n");
    const start = output.findIndex((line) => line.startsWith("Starting..."));
    yield* Console.log(
      (start === -1 ? [] : output.slice(start))
        .filter((line) => !/^(?:Starting|Finished)/u.test(line))
        .slice(0, 40)
        .join("\n"),
    );
    yield* Console.log(
      `FAIL: domain.ts and the model disagree. Bring the model's operator in line with the code (or the code with the model), then rerun. Output: ${out}/Conformance.out`,
    );
  }

  yield* Console.log(
    "== rules: RunningMeansApplied, DegradedMeansFailed, ExitedMeansDied, PortTakenMeansStranger, RunnerEndsTheRun, KilledMeansCrashed",
  );
  const rules = yield* checkModel("ServerStart.tla", "main.cfg");
  const lines = rules.output.split("\n");
  if (rules.passed) {
    yield* Console.log(
      lines.filter((line) => line.includes("distinct states found")).join("\n"),
    );
    yield* Console.log("ok");
  } else {
    yield* Console.log(
      lines
        .filter((line) => /^Error|violated|^State \d+:/u.test(line))
        .map((line) => line.replace(/ line \d.*/u, ""))
        .join("\n"),
    );
    yield* Console.log(
      `FAIL: a rule broke. Read the path with /statechart before you decide it is a bug. Output: ${out}/main.out`,
    );
  }

  const sync = SYNC_COMMIT.exec(
    yield* fs.readFileString(path.join(ROOT, SKILL)),
  )?.groups?.sync;
  if (sync === undefined) {
    yield* Console.log(`FAIL: no sync commit found in ${SKILL}`);
    return yield* new SyncCommitMissingError({ skill: SKILL });
  }
  yield* Console.log(
    `== covered code against the sync commit ${sync.slice(0, 12)}`,
  );
  const changed = yield* run(ROOT, "git", [
    "diff",
    "--stat",
    sync,
    "--",
    ...COVERED,
  ]);
  yield* Console.log(
    changed === ""
      ? "ok"
      : `${changed}STALE: the conformance check covers only stateOf, listenerOf and applyOf. Compare the rest of this diff with the model's actions, as the skill's coverage table says.`,
  );

  if (!conformance.passed || !rules.passed)
    return yield* new ModelCheckFailedError({ out });
  if (changed !== "") return yield* new CoveredCodeChangedError({ sync });
});

check.pipe(
  Effect.scoped,
  Effect.provide(NodeServices.layer),
  NodeRuntime.runMain,
);
