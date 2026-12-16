/**
 * What an app's Alchemy stacks share on a {@link Deployed} stage: the providers, the state store,
 * the `secrets` policy, and the check that the stage's environment holds every field the app
 * declares ({@link requireStageEnv}).
 *
 * A deployed stage's values reach the deploy in its environment: `rigging stage deploy` parses
 * them from `RIGGING_STAGE_ENV` in GitHub Actions.
 *
 * {@link stageState} admits a run on a deployed stage only from the `stage` CLI, a deploy only
 * in GitHub Actions on the stage's branch, and only the Alchemy command that run is for
 * ({@link deployedRunRefusal}). Alchemy builds the state store on every command that addresses a
 * stage, `destroy` included, which never runs the stack's program; so a hand-run
 * `alchemy deploy`, `plan` or `destroy --stage production` dies before it reads state.
 *
 * Stack-time only: imports Alchemy, so no Worker bundle may carry it. {@link Deployed} and the
 * other names a bundle needs stay in `stage.ts`.
 *
 * @see `~/.claude/skills/coder/references/deployed-stages.md` for the lifecycle these enforce.
 * @module
 */
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Function from "effect/Function";
import * as Layer from "effect/Layer";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SchemaAST from "effect/SchemaAST";

import {
  branchOf,
  Deployed,
  environmentOf,
  ResettableDeployed,
  STAGE_RUN,
  StageRun,
} from "./stage.ts";

const isDeployed = Schema.is(Deployed);

/**
 * The stack's state store, chosen by the stage's environment. State lives where the resources
 * live: `dev`, `test` and `e2e` run in workerd and its simulators, so their state is local under
 * `.alchemy/`; `staging` and `production` run in Cloudflare, so their state does too, behind
 * {@link guardDeployedRun}.
 *
 * `Test.make`'s own `state` option is built outside the stage, so integ files pass none and use
 * this layer from the stack.
 */
export const stageState = Layer.unwrap(
  Effect.gen(function* () {
    yield* guardDeployedRun;
    const environment = yield* environmentOf(yield* Alchemy.Stage);
    return Match.value(environment).pipe(
      Match.whenOr("dev", "test", "e2e", () => Alchemy.localState()),
      Match.whenOr("staging", "production", () => Cloudflare.state()),
      Match.exhaustive,
    );
  }),
);

export class UnsafeNukeRefusedError extends Schema.TaggedError<UnsafeNukeRefusedError>()(
  "UnsafeNukeRefusedError",
  {},
) {
  override get message() {
    return "alchemy unsafe nuke deletes every Alchemy resource the account holds, every app's staging and production included, so an app stack refuses it. Reset local data with vp run db:reset and staging with vp run stage reset staging";
  }
}

/** Dies when this process is `alchemy unsafe nuke`. */
export const refuseUnsafeNuke: Effect.Effect<void> = Effect.suspend(() =>
  alchemyCommandOf(process.argv) === "unsafe"
    ? Effect.die(new UnsafeNukeRefusedError())
    : Effect.void,
);

/**
 * The `providers` option of every app stack: Cloudflare's, behind
 * {@link refuseUnsafeNuke}. Nuke builds a stack's providers and nothing else, no stage and no
 * state store (Alchemy's `src/Alchemist/Nuke.ts`), so {@link guardDeployedRun} never runs, and it
 * deletes across the whole account, not one stage.
 */
export const stageProviders: ReturnType<typeof Cloudflare.providers> =
  Layer.unwrap(Effect.as(refuseUnsafeNuke, Cloudflare.providers()));

/**
 * The `secrets` option of every app stack. A per-developer stage reads `.env`, then the shell. A
 * {@link Deployed} stage reads no file: `rigging stage deploy` puts the stage's values in the
 * shell. Its list is empty rather than `ProcessEnv({ disabled: true })` because Alchemy appends
 * the shell to any list that does not name it, and the providers are built under the same
 * configuration, so the shell is where `rigging stage deploy` hands the deploy its Cloudflare
 * credentials.
 *
 * Declaring `secrets` also makes `--env-file` a hard error, so no flag can bring a file back.
 */
export const deployedSecrets: Alchemy.StackSecrets = ({ stage }) =>
  isDeployed(stage) ? [] : [Alchemy.Secrets.DotEnv()];

/**
 * The variables a run on a {@link Deployed} stage is judged by, in an environment such as
 * `process.env`. The index signature takes any `@types/node`'s `ProcessEnv`: one that declares a
 * named variable (25.x declares `TZ`) shares no property with these, which TypeScript refuses.
 */
export interface DeployedRunEnv {
  readonly [name: string]: string | undefined;
  readonly GITHUB_ACTIONS?: string | undefined;
  readonly GITHUB_REF_NAME?: string | undefined;
  readonly [STAGE_RUN]?: string | undefined;
}

/** Alchemy's CLI commands, as its `src/Cli/main.ts` lists them. */
export const AlchemyCommand = Schema.Literals([
  "provider",
  "deploy",
  "dev",
  "destroy",
  "plan",
  "logs",
  "profile",
  "state",
  "drift",
  "unsafe",
]);
export type AlchemyCommand = typeof AlchemyCommand.Type;

/**
 * The command Alchemy's CLI runs for `argv`, `undefined` outside its CLI. Alchemy picks it the
 * same way, as the first argument naming a command, so the two cannot disagree.
 *
 * @see `requestedCommand` in Alchemy's `src/Cli/main.ts`
 */
export const alchemyCommandOf = (
  argv: readonly string[],
): AlchemyCommand | undefined => argv.slice(2).find(Schema.is(AlchemyCommand));

const inGitHubActionsOnBranch = (
  stage: Deployed,
  env: DeployedRunEnv,
): Option.Option<string> => {
  const branch = branchOf(stage);
  if (env.GITHUB_ACTIONS === "true" && env.GITHUB_REF_NAME === branch)
    return Option.none();
  const where =
    env.GITHUB_ACTIONS === "true"
      ? `GitHub Actions on ${env.GITHUB_REF_NAME ?? "(no ref)"}`
      : "outside GitHub Actions";
  return Option.some(
    `${stage} deploys only from GitHub Actions on ${branch}, not ${where}: push to ${branch} to deploy it`,
  );
};

const anywhere = (): Option.Option<string> => Option.none();

const permits: Record.ReadonlyRecord<
  StageRun,
  {
    readonly commands: readonly AlchemyCommand[];
    readonly stages: readonly Deployed[];
    readonly origin: (
      stage: Deployed,
      env: DeployedRunEnv,
    ) => Option.Option<string>;
  }
> = {
  check: { commands: ["plan"], stages: Deployed.literals, origin: anywhere },
  deploy: {
    commands: ["deploy"],
    stages: Deployed.literals,
    origin: inGitHubActionsOnBranch,
  },
  destroy: {
    commands: ["destroy"],
    stages: Deployed.literals,
    origin: anywhere,
  },
  reset: {
    commands: ["destroy"],
    stages: ResettableDeployed.literals,
    origin: anywhere,
  },
  up: { commands: ["deploy"], stages: Deployed.literals, origin: anywhere },
};

const isStageRun = Schema.is(StageRun);

const ONLY_STAGE_DESTROYS =
  "only vp run stage destroy (or reset for staging) destroys a deployed stage";

/**
 * Why Alchemy must not run `command` on `stage` here, or `None`. The `stage` CLI names its reason
 * in {@link STAGE_RUN}; each reason may run only the commands and stages {@link permits} gives it,
 * and only from its `origin`: a `deploy` only in GitHub Actions on the stage's branch. Anywhere
 * else a deploy would ship whatever the checkout holds, not what the branch holds, and a destroy
 * would delete the stage's data.
 */
export const deployedRunRefusal = (
  stage: Deployed,
  command: AlchemyCommand | undefined,
  env: DeployedRunEnv,
): Option.Option<string> => {
  const run = env[STAGE_RUN];
  if (run === undefined)
    return Option.some(
      command === "destroy"
        ? `${stage} is not destroyed by hand: ${ONLY_STAGE_DESTROYS}`
        : `${stage} deploys from GitHub Actions on push to ${branchOf(stage)}. Plan it with vp run stage check ${stage}`,
    );
  if (!isStageRun(run))
    return Option.some(
      `${STAGE_RUN} is "${run}", not one of ${StageRun.literals.join(", ")}. Only vp run stage sets it; unset it`,
    );
  const permit = permits[run];
  if (
    command === undefined ||
    !permit.commands.includes(command) ||
    !permit.stages.includes(stage)
  )
    return Option.some(
      `vp run stage ${run} runs alchemy ${permit.commands.join(" or ")} on ${permit.stages.join(" or ")}, not alchemy ${command ?? "(no command)"} on ${stage}${command === "destroy" ? `: ${ONLY_STAGE_DESTROYS}` : ""}`,
    );
  return permit.origin(stage, env);
};

export class DeployedRunRefusedError extends Schema.TaggedError<DeployedRunRefusedError>()(
  "DeployedRunRefusedError",
  { reason: Schema.String },
) {
  override get message() {
    return this.reason;
  }
}

/**
 * Dies on a {@link Deployed} stage unless {@link deployedRunRefusal} allows this process's Alchemy
 * command. {@link stageState} runs it as it builds; a stack with another store runs it the same way.
 */
export const guardDeployedRun: Effect.Effect<void, never, Alchemy.Stage> =
  Effect.flatMap(Alchemy.Stage, (stage) => {
    if (!isDeployed(stage)) return Effect.void;
    const refusal = deployedRunRefusal(
      stage,
      alchemyCommandOf(process.argv),
      process.env,
    );
    return Option.isSome(refusal)
      ? Effect.die(new DeployedRunRefusedError({ reason: refusal.value }))
      : Effect.void;
  });

/**
 * An app's deployed-stage fields, the default export of `stacks/stage-env.ts`: one field per
 * variable, named after it, a secret as `Schema.Redacted(...)`, one only some stages set as
 * `Schema.optional(...)` or `Schema.optionalKey(...)`. Each decodes from the variable's string with
 * no services.
 */
export type StageFields = Schema.Struct<Schema.Struct.Fields> &
  Schema.Codec<unknown>;

/**
 * One field as `Config` reads it from an environment. `Absent` is an optional field with no
 * value, which `Config` takes an empty string to be; a required field with none is `Invalid`.
 * `Set` holds the raw string, a secret when the field decodes to a `Redacted`.
 */
export type StageFieldEnv =
  | { readonly _tag: "Absent"; readonly name: string }
  | { readonly _tag: "Invalid"; readonly name: string }
  | {
      readonly _tag: "Set";
      readonly name: string;
      readonly value: Redacted.Redacted;
      readonly secret: boolean;
    };

/**
 * Parses each of `fields` from `env` as `Config` reads it in a Worker. A parse failure's own
 * message can quote the value, a secret included, so an invalid field carries only its name.
 */
export const checkStageEnv = (
  fields: StageFields,
  env: Record.ReadonlyRecord<string, string | undefined>,
): Effect.Effect<readonly StageFieldEnv[]> => {
  const provider = ConfigProvider.fromEnv({
    env: Record.filterMap(
      env,
      Result.liftPredicate(Predicate.isNotUndefined, Function.constVoid),
    ),
  });
  return Effect.forEach(Record.toEntries(fields.fields), ([name, field]) =>
    Effect.gen(function* () {
      const raw = yield* Effect.option(
        Config.schema(Schema.String, name).parse(provider),
      );
      if (Option.isNone(raw))
        return {
          _tag: SchemaAST.isOptional(field.ast) ? "Absent" : "Invalid",
          name,
        } as const;
      const parsed = yield* Effect.option(
        Config.schema(field as StageFields, name).parse(provider),
      );
      return Option.match(parsed, {
        onNone: (): StageFieldEnv => ({ _tag: "Invalid", name }),
        onSome: (value): StageFieldEnv => ({
          _tag: "Set",
          name,
          value: Redacted.make(raw.value),
          secret: Redacted.isRedacted(value),
        }),
      });
    }),
  );
};

export class StageEnvMissingError extends Schema.TaggedError<StageEnvMissingError>()(
  "StageEnvMissingError",
  { stage: Deployed, names: Schema.Array(Schema.String) },
) {
  override get message() {
    return `${this.stage}'s environment lacks or has invalid ${this.names.join(", ")}. Add them to .env.${this.stage} and run vp run stage up ${this.stage}`;
  }
}

/**
 * The app stack's first step. On a {@link Deployed} stage it dies unless the environment holds
 * every required one of `fields` and each optional one it holds is valid, so a deploy
 * missing a configuration variable fails instead of binding nothing where a Worker reads `Config.option`.
 *
 * @example
 * export default Alchemy.Stack("app", { providers: stageProviders, state: stageState, secrets: deployedSecrets },
 *   Effect.gen(function* () {
 *     yield* requireStageEnv(StageEnv);
 *     // ...
 *   }),
 * );
 */
export const requireStageEnv = Effect.fn("DeployedStack.requireStageEnv")(
  function* (
    fields: StageFields,
  ): Effect.fn.Return<void, never, Alchemy.Stage> {
    const stage = yield* Alchemy.Stage;
    if (!isDeployed(stage)) return;
    const invalid = (yield* checkStageEnv(fields, process.env))
      .filter((field) => field._tag === "Invalid")
      .map(({ name }) => name);
    if (invalid.length > 0)
      return yield* Effect.die(
        new StageEnvMissingError({ stage, names: invalid }),
      );
  },
);
