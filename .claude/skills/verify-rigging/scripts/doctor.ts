#!/usr/bin/env vpx
import * as path from "node:path";
import process from "node:process";

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as Console from "effect/Console";
import * as Data from "effect/Data";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Runtime from "effect/Runtime";

import {
  evidenceOf,
  loadRun,
  record,
  recordsUnder,
  ROOT,
  type Run,
  runDirectory,
  RUNS,
  saveRun,
  scratchOf,
} from "./run.ts";

const GROUPS = [
  "server",
  "browser",
  "local",
  "stage",
  "logs",
  "refs",
  "worktree",
];
const TOOLS = ["ps", "lsof", "curl"];

class DoctorFailedError extends Data.TaggedError("DoctorFailedError")<{
  readonly report: string;
}> {
  readonly [Runtime.errorReported] = false;
  override get message() {
    return `doctor: a check failed; see ${this.report}`;
  }
}

class PackFailedError extends Data.TaggedError("PackFailedError")<{
  readonly evidence: string;
}> {
  readonly [Runtime.errorReported] = false;
  override get message() {
    return `doctor: packing the tarball failed; see ${this.evidence}`;
  }
}

const onPath = Effect.fn("Doctor.onPath")(function* (tool: string) {
  const fs = yield* FileSystem.FileSystem;
  for (const directory of (process.env.PATH ?? "").split(path.delimiter))
    if (directory !== "" && (yield* fs.exists(path.join(directory, tool))))
      return true;
  return false;
});

/**
 * Begins a run. Scratch gets its own `package.json` and `.git`, so rigging's app root and git's
 * repository stop there: a step that forgets `--in` still acts inside the run, never on the checkout.
 */
const begin = Effect.fn("Doctor.begin")(function* (tarball: boolean) {
  const fs = yield* FileSystem.FileSystem;
  const stamp = DateTime.formatIso(yield* DateTime.now).replaceAll(
    /[-:]|\.\d+/gu,
    "",
  );
  const head = yield* record(
    { stamp, commit: "", build: { _tag: "Source" } },
    path.join(RUNS, stamp, "evidence/doctor/01-head"),
    ROOT,
    ["git", "rev-parse", "HEAD"],
  );
  const run: Run = {
    stamp,
    commit: head.stdout.trim(),
    build: { _tag: "Source" },
  };
  const scratch = scratchOf(run);
  yield* fs.makeDirectory(scratch, { recursive: true });
  yield* fs.writeFileString(
    path.join(scratch, "package.json"),
    `${JSON.stringify({ name: "verify-rigging-scratch", private: true }, null, 2)}\n`,
  );
  yield* record(
    run,
    path.join(evidenceOf(run), "doctor/00-scratch-git"),
    scratch,
    ["git", "init", "-q", "--initial-branch=main"],
  );
  yield* saveRun(run);
  if (!tarball) return run;
  const doctor = path.join(evidenceOf(run), "doctor");
  const built = yield* record(run, path.join(doctor, "00-build"), ROOT, [
    "vp",
    "run",
    "build",
  ]);
  const packed = yield* record(run, path.join(doctor, "00-pack"), ROOT, [
    "npm",
    "pack",
    path.join(ROOT, "dist"),
    "--pack-destination",
    scratchOf(run),
  ]);
  if (built.exitCode !== 0 || packed.exitCode !== 0)
    return yield* new PackFailedError({ evidence: doctor });
  const file = path.join(
    scratchOf(run),
    packed.stdout.trim().split("\n").at(-1) ?? "",
  );
  const withTarball: Run = { ...run, build: { _tag: "Tarball", file } };
  yield* saveRun(withTarball);
  return withTarball;
});

const doctor = Command.make(
  "doctor",
  {
    fresh: Flag.Boolean("new").pipe(
      Flag.withDefault(false),
      Flag.withDescription(
        "Begin a new run: a fresh $RUN with scratch/ and evidence/, which step.ts and cleanup.ts then use",
      ),
    ),
    tarball: Flag.Boolean("tarball").pipe(
      Flag.withDefault(false),
      Flag.withDescription(
        "With --new: build and pack the package, and drive `rigging` from the tarball instead of the source",
      ),
    ),
  },
  Effect.fn("Doctor.doctor")(function* ({ fresh, tarball }) {
    const fs = yield* FileSystem.FileSystem;
    const run = fresh ? yield* begin(tarball) : yield* loadRun();
    const evidence = path.join(evidenceOf(run), "doctor");
    const lines: string[] = [];
    let failed = false;
    const check = (ok: boolean, line: string) => {
      failed ||= !ok;
      lines.push(`${ok ? "ok  " : "FAIL"}  ${line}`);
    };

    const head = fresh
      ? run.commit
      : (yield* record(run, path.join(evidence, "01-head"), ROOT, [
          "git",
          "rev-parse",
          "HEAD",
        ])).stdout.trim();
    const status = yield* record(run, path.join(evidence, "02-status"), ROOT, [
      "git",
      "status",
      "--short",
    ]);
    const build =
      run.build._tag === "Source"
        ? "source"
        : `tarball ${path.basename(run.build.file)}`;
    yield* fs.writeFileString(
      path.join(evidenceOf(run), "build.txt"),
      [
        `commit ${run.commit}`,
        `build ${build}`,
        `uncommitted ${status.stdout.trim() === "" ? "none" : status.stdout.trimEnd().split("\n").join("; ")}`,
        "",
      ].join("\n"),
    );
    check(
      head === run.commit,
      `run ${run.stamp} drives commit ${run.commit.slice(0, 12)} from ${build}${head === run.commit ? "" : `, but HEAD is now ${head.slice(0, 12)}: begin a new run`}`,
    );

    const top = yield* record(
      run,
      path.join(evidence, "03-scratch-top"),
      scratchOf(run),
      ["git", "rev-parse", "--show-toplevel"],
    );
    check(
      top.stdout.trim() === scratchOf(run) &&
        (yield* fs.exists(path.join(scratchOf(run), "package.json"))),
      "scratch is its own repository and app, so a step without --in stays in the run",
    );

    const usage = yield* record(
      run,
      path.join(evidence, "04-usage"),
      scratchOf(run),
      ["rigging"],
    );
    const missing = GROUPS.filter(
      (group) => !usage.stderr.includes(`  ${group} `),
    );
    check(
      usage.exitCode === 0 && missing.length === 0,
      `rigging prints usage with ${GROUPS.join(", ")} (exit ${String(usage.exitCode)}${missing.length === 0 ? "" : `, missing ${missing.join(", ")}`})`,
    );

    for (const tool of TOOLS) check(yield* onPath(tool), `${tool} is on PATH`);

    const gh = yield* record(
      run,
      path.join(evidence, "05-gh"),
      scratchOf(run),
      ["gh", "pr", "list"],
    );
    check(
      gh.exitCode !== 0 && gh.stderr.includes("verify-rigging"),
      "gh in a step is the skill's failing stand-in, so nothing reaches GitHub",
    );

    const stranded = (yield* recordsUnder(RUNS)).filter(
      (file) => !file.startsWith(`${runDirectory(run.stamp)}${path.sep}`),
    );
    check(
      stranded.length === 0,
      stranded.length === 0
        ? "no earlier run left a server recorded"
        : `earlier runs left servers recorded; stop them with cleanup.ts --run <stamp>:\n${stranded.map((file) => `      ${file}`).join("\n")}`,
    );
    for (const file of yield* recordsUnder(scratchOf(run)))
      lines.push(`info  this run's server is recorded: ${file}`);

    lines.push(`RUN=${runDirectory(run.stamp)}`);
    const report = path.join(evidence, "doctor.txt");
    yield* fs.writeFileString(report, `${lines.join("\n")}\n`);
    yield* Console.log(lines.join("\n"));
    if (failed) return yield* new DoctorFailedError({ report });
  }),
).pipe(
  Command.withDescription(
    "Check that this checkout is worth driving, and with --new begin a verification run. Writes $RUN/evidence/build.txt and $RUN/evidence/doctor/.",
  ),
);

Command.runWith(doctor, { version: "1.0.0" })(process.argv.slice(2)).pipe(
  Effect.provide(NodeServices.layer),
  NodeRuntime.runMain,
);
