import { assert, describe, expect, it } from "@effect/vitest";
import * as Alchemy from "alchemy";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import {
  AlchemyCommand,
  alchemyCommandOf,
  checkStageEnv,
  deployedRunRefusal,
  DeployedRunRefusedError,
  guardDeployedRun,
  refuseUnsafeNuke,
  requireStageEnv,
  StageEnvMissingError,
  type StageFieldEnv,
  UnsafeNukeRefusedError,
} from "./deployed-stack.ts";
import { branchOf, Deployed, STAGE_RUN, StageRun } from "./stage.ts";

const Fields = Schema.Struct({
  API_KEY: Schema.NonEmptyString,
  API_SECRET: Schema.Redacted(Schema.NonEmptyString),
  CONTROL_TOKEN: Schema.optional(
    Schema.Redacted(Schema.String.check(Schema.isPattern(/^ct_/u))),
  ),
  REGION: Schema.optionalKey(Schema.Literals(["eu", "us"])),
});

const shown = (fields: readonly StageFieldEnv[]) =>
  fields.map((field) =>
    field._tag === "Set"
      ? { ...field, value: Redacted.value(field.value) }
      : field,
  );

describe("checkStageEnv", () => {
  it.effect(
    "finds a required field the environment lacks or holds invalid, and reads a secret's raw string",
    () =>
      Effect.gen(function* () {
        assert.deepStrictEqual(
          shown(yield* checkStageEnv(Fields, { API_KEY: "", API_SECRET: "s" })),
          [
            { _tag: "Invalid", name: "API_KEY" },
            { _tag: "Set", name: "API_SECRET", value: "s", secret: true },
            { _tag: "Absent", name: "CONTROL_TOKEN" },
            { _tag: "Absent", name: "REGION" },
          ],
        );
        assert.deepStrictEqual(shown(yield* checkStageEnv(Fields, {})), [
          { _tag: "Invalid", name: "API_KEY" },
          { _tag: "Invalid", name: "API_SECRET" },
          { _tag: "Absent", name: "CONTROL_TOKEN" },
          { _tag: "Absent", name: "REGION" },
        ]);
      }),
  );

  it.effect(
    "sets an optional field the environment holds, and finds one invalid",
    () =>
      Effect.gen(function* () {
        const required = { API_KEY: "key", API_SECRET: "s" };
        assert.deepStrictEqual(
          shown(
            yield* checkStageEnv(Fields, {
              ...required,
              CONTROL_TOKEN: "ct_1",
              REGION: "eu",
            }),
          ).slice(2),
          [
            { _tag: "Set", name: "CONTROL_TOKEN", value: "ct_1", secret: true },
            { _tag: "Set", name: "REGION", value: "eu", secret: false },
          ],
        );
        assert.deepStrictEqual(
          shown(
            yield* checkStageEnv(Fields, {
              ...required,
              CONTROL_TOKEN: "bad",
              REGION: "mars",
            }),
          ).slice(2),
          [
            { _tag: "Invalid", name: "CONTROL_TOKEN" },
            { _tag: "Invalid", name: "REGION" },
          ],
        );
      }),
  );

  it.effect(
    "takes an empty optional value as absent, as Config reads it in a Worker",
    () =>
      Effect.gen(function* () {
        assert.deepStrictEqual(
          shown(
            yield* checkStageEnv(Fields, {
              API_KEY: "key",
              API_SECRET: "s",
              CONTROL_TOKEN: "",
              REGION: "",
            }),
          ).slice(2),
          [
            { _tag: "Absent", name: "CONTROL_TOKEN" },
            { _tag: "Absent", name: "REGION" },
          ],
        );
      }),
  );

  it.effect("reads each variable of the environment once", () =>
    Effect.gen(function* () {
      const reads: string[] = [];
      const env = {
        get API_KEY() {
          reads.push("API_KEY");
          return reads.length === 1 ? "first" : "second";
        },
        API_SECRET: "s",
      };
      assert.deepStrictEqual(
        shown(yield* checkStageEnv(Fields, env)).slice(0, 1),
        [{ _tag: "Set", name: "API_KEY", value: "first", secret: false }],
      );
      assert.deepStrictEqual(reads, ["API_KEY"]);
    }),
  );
});

describe("alchemyCommandOf", () => {
  it("finds the first word naming an Alchemy command, as Alchemy's CLI does", () => {
    expect(
      alchemyCommandOf(["node", "cli.js", "destroy", "--stage", "production"]),
    ).toBe("destroy");
    expect(
      alchemyCommandOf(["node", "cli.js", "deploy", "--config", "plan.ts"]),
    ).toBe("deploy");
    expect(alchemyCommandOf(["node", "vitest"])).toBeUndefined();
  });
});

describe("deployedRunRefusal", () => {
  const actions = (ref: string) => ({
    GITHUB_ACTIONS: "true",
    GITHUB_REF_NAME: ref,
  });
  const admitted: Record<
    StageRun,
    Partial<Record<Deployed, AlchemyCommand>>
  > = {
    check: { staging: "plan", production: "plan" },
    deploy: { staging: "deploy", production: "deploy" },
    destroy: { staging: "destroy", production: "destroy" },
    reset: { staging: "destroy" },
    up: { staging: "deploy", production: "deploy" },
  };
  const commands = [...AlchemyCommand.literals, undefined] as const;

  it("admits each run only its own command on its own stages", () => {
    for (const run of StageRun.literals)
      for (const stage of Deployed.literals)
        for (const command of commands) {
          const env = { [STAGE_RUN]: run, ...actions(branchOf(stage)) };
          expect(
            Option.isNone(deployedRunRefusal(stage, command, env)),
            `${run} ${String(command)} ${stage}`,
          ).toBe(command !== undefined && admitted[run][stage] === command);
        }
  });

  it("admits a deploy only in GitHub Actions on the stage's branch", () => {
    const cases = [
      ["staging", {}, "not outside GitHub Actions: push to main"],
      ["staging", { GITHUB_REF_NAME: "main" }, "not outside GitHub Actions"],
      [
        "staging",
        { GITHUB_ACTIONS: "false", GITHUB_REF_NAME: "main" },
        "not outside GitHub Actions",
      ],
      ["staging", actions("production"), "not GitHub Actions on production"],
      ["staging", { GITHUB_ACTIONS: "true" }, "not GitHub Actions on (no ref)"],
      [
        "production",
        actions("main"),
        "deploys only from GitHub Actions on production, not GitHub Actions on main: push to production",
      ],
      ["staging", actions("main"), undefined],
      ["production", actions("production"), undefined],
    ] as const;
    for (const [stage, env, refusal] of cases) {
      const result = deployedRunRefusal(stage, "deploy", {
        [STAGE_RUN]: "deploy",
        ...env,
      });
      if (refusal === undefined) expect(result).toStrictEqual(Option.none());
      else expect(Option.getOrThrow(result)).toContain(refusal);
    }
  });

  it("admits every other run outside GitHub Actions", () => {
    for (const run of StageRun.literals.filter((run) => run !== "deploy"))
      for (const stage of Deployed.literals) {
        const command = admitted[run][stage];
        if (command !== undefined)
          expect(
            deployedRunRefusal(stage, command, { [STAGE_RUN]: run }),
          ).toStrictEqual(Option.none());
      }
  });

  it("takes a ProcessEnv that declares a named variable, as @types/node 25 does", () => {
    const env: { TZ?: string; [name: string]: string | undefined } = {
      [STAGE_RUN]: "deploy",
      ...actions("main"),
    };
    expect(deployedRunRefusal("staging", "deploy", env)).toStrictEqual(
      Option.none(),
    );
  });

  it("refuses a hand-run deploy or plan, in GitHub Actions or not, naming the push and the plan command", () => {
    for (const env of [{}, actions("production")])
      for (const command of ["deploy", "plan"] as const) {
        const refusal = Option.getOrThrow(
          deployedRunRefusal("production", command, env),
        );
        expect(refusal).toContain(
          "production deploys from GitHub Actions on push to production",
        );
        expect(refusal).toContain("vp run stage check production");
      }
  });

  it("refuses a hand-run destroy, naming the commands that destroy", () => {
    for (const stage of Deployed.literals)
      expect(
        Option.getOrThrow(deployedRunRefusal(stage, "destroy", {})),
      ).toContain(
        "only vp run stage destroy (or reset for staging) destroys a deployed stage",
      );
  });

  it("refuses a reason the CLI never sets, the retired Workers Builds run included", () => {
    for (const run of ["1", "builds"])
      expect(
        Option.getOrThrow(
          deployedRunRefusal("staging", "deploy", {
            [STAGE_RUN]: run,
            ...actions("main"),
          }),
        ),
      ).toContain("Only vp run stage sets it");
    expect(
      Option.isSome(
        deployedRunRefusal("staging", "deploy", {
          WORKERS_CI: "1",
          WORKERS_CI_BRANCH: "main",
        }),
      ),
    ).toBe(true);
  });
});

const withRun = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  env: Record<string, string>,
  argv: readonly string[],
) =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      const saved = { env: { ...process.env }, argv: process.argv };
      for (const name of [
        "GITHUB_ACTIONS",
        "GITHUB_REF_NAME",
        STAGE_RUN,
        ...Object.keys(Fields.fields),
      ])
        Reflect.deleteProperty(process.env, name);
      Object.assign(process.env, env);
      process.argv = ["node", "cli.js", ...argv];
      return saved;
    }),
    () => Effect.exit(effect),
    (saved) =>
      Effect.sync(() => {
        process.env = saved.env;
        process.argv = saved.argv;
      }),
  );

const defect = (exit: Exit.Exit<unknown, unknown>) =>
  Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined;

describe("guardDeployedRun", () => {
  const guard = (stage: string, env: Record<string, string>) =>
    withRun(
      guardDeployedRun.pipe(Effect.provideService(Alchemy.Stage, stage)),
      env,
      ["destroy", "--stage", stage, "--yes"],
    );

  it.effect(
    "refuses a destroy of production run by hand or for any reason but destroy",
    () =>
      Effect.gen(function* () {
        const envs: readonly Record<string, string>[] = [
          {},
          { [STAGE_RUN]: "check" },
          { [STAGE_RUN]: "reset" },
        ];
        for (const env of envs)
          assert.instanceOf(
            defect(yield* guard("production", env)),
            DeployedRunRefusedError,
          );
      }),
  );

  it.effect(
    "lets destroy destroy either stage, reset destroy staging, and any command run on a per-developer stage",
    () =>
      Effect.gen(function* () {
        for (const stage of ["staging", "production"])
          assert.isTrue(
            Exit.isSuccess(yield* guard(stage, { [STAGE_RUN]: "destroy" })),
          );
        assert.isTrue(
          Exit.isSuccess(yield* guard("staging", { [STAGE_RUN]: "reset" })),
        );
        assert.isTrue(Exit.isSuccess(yield* guard("dev-mw", {})));
      }),
  );
});

describe("refuseUnsafeNuke", () => {
  it.effect(
    "refuses alchemy unsafe nuke and lets every other command build",
    () =>
      Effect.gen(function* () {
        assert.instanceOf(
          defect(
            yield* withRun(refuseUnsafeNuke, {}, [
              "unsafe",
              "nuke",
              "alchemy.run.ts",
              "--dry-run",
            ]),
          ),
          UnsafeNukeRefusedError,
        );
        for (const argv of [
          ["deploy", "--stage", "dev-mw"],
          ["destroy", "--stage", "staging"],
          [],
        ])
          assert.isTrue(
            Exit.isSuccess(yield* withRun(refuseUnsafeNuke, {}, argv)),
          );
      }),
  );
});

describe("requireStageEnv", () => {
  const guard = (stage: string, env: Record<string, string>) =>
    withRun(
      requireStageEnv(Fields).pipe(Effect.provideService(Alchemy.Stage, stage)),
      env,
      ["deploy", "--stage", stage],
    );

  it.effect(
    "fails a deployed stage's deploy whose environment lacks a field, naming it, and ignores a per-developer stage",
    () =>
      Effect.gen(function* () {
        const missing = defect(yield* guard("staging", { API_KEY: "key" }));
        assert.instanceOf(missing, StageEnvMissingError);
        assert.deepStrictEqual(missing.names, ["API_SECRET"]);
        assert.include(missing.message, "vp run stage up staging");
        assert.isTrue(
          Exit.isSuccess(
            yield* guard("production", { API_KEY: "key", API_SECRET: "s" }),
          ),
        );
        assert.isTrue(Exit.isSuccess(yield* guard("dev-mw", {})));
      }),
  );

  it.effect(
    "passes a deployed stage without an optional field, and fails one holding it invalid",
    () =>
      Effect.gen(function* () {
        const required = { API_KEY: "key", API_SECRET: "s" };
        assert.isTrue(
          Exit.isSuccess(
            yield* guard("staging", { ...required, CONTROL_TOKEN: "ct_1" }),
          ),
        );
        const invalid = defect(
          yield* guard("production", { ...required, CONTROL_TOKEN: "bad" }),
        );
        assert.instanceOf(invalid, StageEnvMissingError);
        assert.deepStrictEqual(invalid.names, ["CONTROL_TOKEN"]);
      }),
  );
});
