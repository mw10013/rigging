#!/usr/bin/env vpx
import * as path from "node:path";
import process from "node:process";

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Argument from "effect/cli/Argument";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import {
  evidenceOf,
  loadRun,
  record,
  ROOT,
  runDirectory,
  scratchOf,
  SKILL,
} from "./run.ts";

const step = Command.make(
  "step",
  {
    name: Argument.String("name").pipe(
      Argument.withDescription(
        "<feature>/<NN-name>: the evidence files are $RUN/evidence/<feature>/<NN-name>.{json,out,err,exit}",
      ),
    ),
    within: Flag.String("in").pipe(
      Flag.withDefault("."),
      Flag.withDescription("The working directory, relative to $RUN/scratch"),
    ),
    env: Flag.KeyValuePair("env").pipe(
      Flag.optional,
      Flag.withDescription("KEY=VALUE added to the command's environment"),
    ),
    argv: Argument.String("command").pipe(
      Argument.atLeast(1),
      Argument.withDescription(
        "The command after --; a leading `rigging` runs the run's build",
      ),
    ),
  },
  Effect.fn("Step.step")(function* ({ name, within, env, argv }) {
    const run = yield* loadRun();
    const feature = path.dirname(name);
    const places: Readonly<Record<string, string>> = {
      run: runDirectory(run.stamp),
      scratch: scratchOf(run),
      evidence: path.join(evidenceOf(run), feature),
      fixtures: path.join(SKILL, "fixtures"),
      checkout: ROOT,
    };
    const expand = (text: string) =>
      text.replaceAll(
        /\{(?<place>run|scratch|evidence|fixtures|checkout)\}/gu,
        (_, place: string) => places[place] ?? place,
      );
    const extra = Object.fromEntries(
      Object.entries(Option.getOrElse(env, () => ({}))).map(([key, value]) => [
        key,
        expand(value),
      ]),
    );
    const result = yield* record(
      run,
      path.join(evidenceOf(run), name),
      path.resolve(scratchOf(run), expand(within)),
      argv.map(expand),
      extra,
    );
    yield* Console.log(
      [
        `== ${name} exit=${String(result.exitCode)}`,
        result.stdout,
        result.stderr,
      ]
        .filter((part) => part !== "")
        .join("\n"),
    );
  }),
).pipe(
  Command.withDescription(
    "Run one drive step in the current verification run and record it as evidence. {run}, {scratch}, {evidence} (this feature's folder), {fixtures} and {checkout} expand in the command, --in and --env.",
  ),
);

Command.runWith(step, { version: "1.0.0" })(process.argv.slice(2)).pipe(
  Effect.provide(NodeServices.layer),
  NodeRuntime.runMain,
);
