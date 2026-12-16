import path from "node:path";
import { pathToFileURL } from "node:url";
import { stripVTControlCharacters } from "node:util";

import * as Array from "effect/Array";
import * as Argument from "effect/cli/Argument";
import * as CliError from "effect/cli/CliError";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Record from "effect/Record";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

import { app } from "#rigging/core/app.ts";
import { capture } from "#rigging/core/child-process.ts";
import { runCommand } from "#rigging/core/command.ts";

import {
  checkStageEnv,
  type StageFieldEnv,
  type StageFields,
} from "./deployed-stack.ts";
import { parseDotenv, serializeDotenv } from "./dotenv.ts";
import { s3CredentialsValue, stageS3Credentials } from "./s3-credentials.ts";
import {
  branchOf,
  Deployed,
  ResettableDeployed,
  STAGE_RUN,
  type StageRun,
  workerNameOf,
} from "./stage.ts";
import {
  confirmationRefusal,
  type CustomDomain,
  describeInventory,
  describeLeftover,
  destroySteps,
  type DurableObjectNamespace,
  type Inventory,
  leftovers,
  type Observed,
  ownedBy,
  resourceOf,
  StateRow,
  workerNamesOf,
} from "./teardown.ts";
import {
  deployTokenOf,
  secretOf,
  WORKFLOW,
  WORKFLOW_PATH,
  workflowText,
} from "./workflow.ts";

class StageError extends Schema.TaggedError<StageError>()("StageError", {
  message: Schema.String,
}) {}

export const STAGE_ENV_MODULE = "stacks/stage-env.ts";

export type StageVariable = Extract<StageFieldEnv, { readonly _tag: "Set" }>;

export const stageVariables = Effect.fn("DeployedStage.stageVariables")(
  function* (
    fields: StageFields,
    file: Record.ReadonlyRecord<string, string>,
    source: string,
  ) {
    const env = yield* checkStageEnv(fields, file);
    const invalid = env
      .filter((field) => field._tag === "Invalid")
      .map(({ name }) => name);
    const undeclared = Record.keys(file).filter(
      (name) => !Record.has(fields.fields, name),
    );
    const problems = [
      ...(invalid.length > 0
        ? [`lacks or has invalid ${invalid.join(", ")}`]
        : []),
      ...(undeclared.length > 0
        ? [
            `holds ${undeclared.join(", ")}, which ${STAGE_ENV_MODULE} does not declare`,
          ]
        : []),
    ];
    if (problems.length > 0)
      return yield* new StageError({
        message: `${source} ${problems.join(" and ")}`,
      });
    return env.filter((field): field is StageVariable => field._tag === "Set");
  },
);

const decodeJson =
  <S extends Schema.Top & { readonly DecodingServices: never }>(
    schema: S,
    what: string,
  ) =>
  (text: string) =>
    Schema.decodeUnknownEffect(Schema.fromJsonString(schema))(text).pipe(
      Effect.mapError(
        () => new StageError({ message: `unexpected output from ${what}` }),
      ),
    );

const cf = (args: readonly string[]) =>
  runCommand("cf", args).pipe(
    Effect.mapError((error) => new StageError({ message: error.message })),
  );

const loadStageFields = Effect.fn("DeployedStage.loadStageFields")(
  function* () {
    const file = path.join(app().root, STAGE_ENV_MODULE);
    const module: unknown = yield* Effect.tryPromise({
      try: () => import(pathToFileURL(file).href),
      catch: () => new StageError({ message: `cannot load ${file}` }),
    });
    const fields = Predicate.hasProperty(module, "default")
      ? module.default
      : undefined;
    if (!Schema.isSchema(fields) || !Predicate.hasProperty(fields, "fields"))
      return yield* new StageError({
        message: `${STAGE_ENV_MODULE} must export a Schema.Struct of the stage's fields as its default`,
      });
    return fields as StageFields;
  },
);

/**
 * Refuses a variable that `package.json`'s `rigging.s3Credentials` declares and the stage's fields
 * or `file` also hold: rigging mints its value, so neither may set it.
 */
const requireNoS3CredentialClash = Effect.fn(
  "DeployedStage.requireNoS3CredentialClash",
)(function* (
  fields: StageFields,
  file: Record.ReadonlyRecord<string, string>,
  source: string,
) {
  const clashing = Record.keys(app().s3Credentials).filter(
    (name) => Record.has(fields.fields, name) || Record.has(file, name),
  );
  if (clashing.length > 0)
    return yield* new StageError({
      message: `${source} or ${STAGE_ENV_MODULE} holds ${clashing.join(", ")}, which package.json's rigging.s3Credentials declares; rigging mints its value, so remove it from them`,
    });
});

const readStageFile = Effect.fn("DeployedStage.readStageFile")(function* (
  stage: Deployed,
) {
  const fields = yield* loadStageFields();
  const name = `.env.${stage}`;
  const text = yield* (yield* FileSystem.FileSystem)
    .readFileString(path.join(app().root, name))
    .pipe(
      Effect.mapError(
        () =>
          new StageError({ message: `cannot read ${name} at ${app().root}` }),
      ),
    );
  const file = parseDotenv(text);
  yield* requireNoS3CredentialClash(fields, file, name);
  return yield* stageVariables(fields, file, name);
});

const workerExists = Effect.fn("DeployedStage.workerExists")(function* (
  name: string,
) {
  const scripts = yield* cf([
    "workers",
    "scripts",
    "search",
    "--name",
    name,
  ]).pipe(
    Effect.flatMap(
      decodeJson(
        Schema.Array(Schema.Struct({ script_name: Schema.String })),
        "cf workers scripts search",
      ),
    ),
  );
  return scripts.some((script) => script.script_name === name);
});

const git = (args: readonly string[]) =>
  runCommand("git", ["-C", app().root, ...args]).pipe(
    Effect.map((output) => output.trim()),
    Effect.mapError((error) => new StageError({ message: error.message })),
  );

const githubRepo = Effect.fn("DeployedStage.githubRepo")(function* () {
  const url = yield* git(["remote", "get-url", "origin"]);
  const match = /github\.com[:/](?<repo>[^/]+\/.+?)(?:\.git)?$/u.exec(url);
  if (match?.groups?.repo === undefined)
    return yield* new StageError({
      message: `origin is not a GitHub repository: ${url}`,
    });
  return match.groups.repo;
});

const CLOUDFLARE_API = "https://api.cloudflare.com/client/v4";
const CloudflareFailure = Schema.Struct({
  errors: Schema.Array(
    Schema.Struct({ code: Schema.Number, message: Schema.String }),
  ),
});

const cloudflareEnv = <A>(config: Config.Config<A>, name: string) =>
  config.pipe(
    Effect.mapError(
      () =>
        new StageError({
          message: `${name} is not set; stage calls the Cloudflare API with CLOUDFLARE_API_TOKEN on CLOUDFLARE_ACCOUNT_ID`,
        }),
    ),
  );

const accountId = cloudflareEnv(
  Config.NonEmptyString("CLOUDFLARE_ACCOUNT_ID"),
  "CLOUDFLARE_ACCOUNT_ID",
);

const isSuccess = (status: number) => status >= 200 && status < 300;

const cloudflareApi = Effect.fn("DeployedStage.cloudflareApi")(function* (
  what: string,
  request: (account: string) => HttpClientRequest.HttpClientRequest,
) {
  const token = yield* cloudflareEnv(
    Config.Redacted("CLOUDFLARE_API_TOKEN"),
    "CLOUDFLARE_API_TOKEN",
  );
  const account = yield* accountId;
  const response = yield* HttpClient.execute(
    request(`${CLOUDFLARE_API}/accounts/${account}`).pipe(
      HttpClientRequest.bearerToken(token),
    ),
  ).pipe(
    Effect.mapError(
      () =>
        new StageError({
          message: `cannot ${what}: the Cloudflare API is unreachable`,
        }),
    ),
  );
  if (isSuccess(response.status)) return response;
  const errors = yield* HttpClientResponse.schemaBodyJson(CloudflareFailure)(
    response,
  ).pipe(
    Effect.map(({ errors }) =>
      errors.map(({ code, message }) => `[${String(code)}] ${message}`),
    ),
    Effect.orElseSucceed(() => []),
  );
  return yield* new StageError({
    message: `cannot ${what}: the Cloudflare API answered ${String(response.status)}${errors.length > 0 ? ` ${errors.join("; ")}` : ""}`,
  });
});

const cloudflareResult = <
  S extends Schema.Top & { readonly DecodingServices: never },
>(
  what: string,
  schema: S,
  request: (account: string) => HttpClientRequest.HttpClientRequest,
) =>
  cloudflareApi(what, request).pipe(
    Effect.flatMap((response) =>
      HttpClientResponse.schemaBodyJson(
        Schema.Struct({ result: Schema.Unknown }),
      )(response).pipe(
        Effect.flatMap(({ result }) =>
          Schema.decodeUnknownEffect(schema)(result),
        ),
        Effect.mapError(
          () =>
            new StageError({
              message: `cannot ${what}: the Cloudflare API's answer does not decode`,
            }),
        ),
      ),
    ),
  );

const PER_PAGE = 50;

const cloudflareList = Effect.fnUntraced(function* <
  S extends Schema.Top & { readonly DecodingServices: never },
>(what: string, item: S, url: (account: string) => string) {
  const items: S["Type"][] = [];
  for (let page = 1; ; page += 1) {
    const result = yield* cloudflareResult(
      what,
      Schema.Array(item),
      (account) =>
        HttpClientRequest.get(url(account)).pipe(
          HttpClientRequest.setUrlParams({
            page: String(page),
            per_page: String(PER_PAGE),
          }),
        ),
    );
    items.push(...result);
    if (result.length < PER_PAGE) return items;
  }
});

const gh = (args: readonly string[]) =>
  runCommand("gh", args).pipe(
    Effect.mapError((error) => new StageError({ message: error.message })),
  );

const exitCodeOf = (
  command: string,
  args: readonly string[],
  env: Record.ReadonlyRecord<string, string | undefined> = {},
) =>
  Effect.flatMap(ChildProcessSpawner.ChildProcessSpawner, (spawner) =>
    spawner.exitCode(
      ChildProcess.make(command, [...args], {
        cwd: app().root,
        stdin: "ignore",
        stdout: "inherit",
        stderr: "inherit",
        env,
        extendEnv: true,
      }),
    ),
  ).pipe(
    Effect.mapError(() => new StageError({ message: `cannot run ${command}` })),
  );

/** `conclusion` is empty until the run completes. */
const DeployRun = Schema.Struct({
  databaseId: Schema.Number,
  url: Schema.String,
  headSha: Schema.String,
  status: Schema.String,
  conclusion: Schema.String,
});
type DeployRun = typeof DeployRun.Type;

const listDeployRuns = (
  repo: string,
  stage: Deployed,
  filter: readonly string[],
) =>
  gh([
    "run",
    "list",
    "--repo",
    repo,
    "--workflow",
    WORKFLOW,
    "--branch",
    branchOf(stage),
    "--limit",
    "20",
    "--json",
    "databaseId,url,headSha,status,conclusion",
    ...filter,
  ]).pipe(Effect.flatMap(decodeJson(Schema.Array(DeployRun), "gh run list")));

const RUN_POLL = Duration.seconds(5);
const RUN_START_TIMEOUT = Duration.minutes(2);

const awaitRun = Effect.fn("DeployedStage.awaitRun")(function* <R>(
  repo: string,
  find: Effect.Effect<Option.Option<DeployRun>, StageError, R>,
  missing: string,
) {
  const found = yield* find.pipe(
    Effect.repeat({
      schedule: Schedule.spaced(RUN_POLL),
      until: Option.isSome,
    }),
    Effect.timeoutOrElse({ duration: RUN_START_TIMEOUT, orElse: () => find }),
  );
  if (Option.isNone(found)) return yield* new StageError({ message: missing });
  const run = found.value;
  yield* Console.error(
    `stage: following run ${String(run.databaseId)}: ${run.url}`,
  );
  const exitCode = yield* exitCodeOf("gh", [
    "run",
    "watch",
    String(run.databaseId),
    "--repo",
    repo,
    "--exit-status",
  ]);
  if (exitCode !== ChildProcessSpawner.ExitCode(0))
    return yield* new StageError({
      message: `run ${String(run.databaseId)} failed; read gh run view ${String(run.databaseId)} --repo ${repo} --log-failed`,
    });
  return run;
});

const dispatch = Effect.fn("DeployedStage.dispatch")(function* (
  repo: string,
  stage: Deployed,
) {
  const dispatched = ["--event", "workflow_dispatch"];
  const before = new Set(
    (yield* listDeployRuns(repo, stage, dispatched)).map(
      ({ databaseId }) => databaseId,
    ),
  );
  yield* gh([
    "workflow",
    "run",
    WORKFLOW,
    "--repo",
    repo,
    "--ref",
    branchOf(stage),
  ]);
  return yield* awaitRun(
    repo,
    listDeployRuns(repo, stage, dispatched).pipe(
      Effect.map(Array.findFirst(({ databaseId }) => !before.has(databaseId))),
    ),
    `no run of ${WORKFLOW} on ${branchOf(stage)} started within ${Duration.format(RUN_START_TIMEOUT)} of the dispatch; see gh run list --repo ${repo} --workflow ${WORKFLOW}`,
  );
});

export const wait = Effect.fn("DeployedStage.wait")(function* (
  stage: Deployed,
) {
  const branch = branchOf(stage);
  const [commit = ""] = (yield* git(["ls-remote", "origin", branch])).split(
    /\s/u,
  );
  if (commit === "")
    return yield* new StageError({
      message: `origin has no branch ${branch}`,
    });
  const repo = yield* githubRepo();
  yield* Console.error(`stage: waiting for the run of ${branch} ${commit}`);
  const run = yield* awaitRun(
    repo,
    listDeployRuns(repo, stage, []).pipe(
      Effect.map(Array.findFirst(({ headSha }) => headSha === commit)),
    ),
    `no run of ${WORKFLOW} for ${branch} ${commit} started within ${Duration.format(RUN_START_TIMEOUT)}; a push that changes only paths rigging.deployPathsIgnore matches starts none`,
  );
  yield* Console.log(String(run.databaseId));
});

/** GitHub dispatches only a workflow that the default branch, main, holds. */
const workflowProblem = Effect.fn("DeployedStage.workflowProblem")(function* (
  stage: Deployed,
) {
  const branches = Array.dedupe([branchOf(stage), "main"]);
  yield* git(["fetch", "origin", ...branches]);
  const wanted = workflowText(app().deployPathsIgnore).trim();
  const problems = (yield* Effect.forEach(branches, (branch) =>
    git(["show", `origin/${branch}:${WORKFLOW_PATH}`]).pipe(
      Effect.map((text) =>
        text === wanted
          ? []
          : [`origin/${branch} holds a ${WORKFLOW_PATH} that is not rigging's`],
      ),
      Effect.orElseSucceed(() => [`origin/${branch} lacks ${WORKFLOW_PATH}`]),
    ),
  )).flat();
  return problems.length > 0
    ? Option.some(
        `${problems.join("; ")}. Run vp run stage workflow, commit the file and push it to ${branches.join(" and ")}, then rerun`,
      )
    : Option.none<string>();
});

const requireWorkflow = (stage: Deployed) =>
  workflowProblem(stage).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.void,
        onSome: (message) => Effect.fail(new StageError({ message })),
      }),
    ),
  );

/** `GITHUB_TOKEN` from the GitHub CLI, unless the shell already holds a token Alchemy reads. */
const githubToken = Effect.fn("DeployedStage.githubToken")(function* () {
  const held = yield* Effect.forEach(
    ["GITHUB_ACCESS_TOKEN", "GITHUB_TOKEN"],
    (name) => Config.option(Config.NonEmptyString(name)),
  ).pipe(Effect.orDie);
  if (held.some(Option.isSome)) return {};
  const token = yield* gh(["auth", "token"]).pipe(
    Effect.mapError(
      () =>
        new StageError({
          message:
            "gh auth token failed; run gh auth login: the CI stack writes the repository secret with that token, which needs the repo scope",
        }),
    ),
  );
  return { GITHUB_TOKEN: token.trim() };
});

const CI_STACK = path.join(
  import.meta.dirname,
  `ci-stack${path.extname(import.meta.filename)}`,
);

const ciStack = Effect.fn("DeployedStage.ciStack")(function* (
  stage: Deployed,
  variables: readonly StageVariable[],
) {
  const stageEnv = yield* Result.match(serializeDotenv(valuesOf(variables)), {
    onFailure: (unwritable) =>
      Effect.fail(
        new StageError({
          message: `.env.${stage} holds ${unwritable.join(", ")}, whose value no dotenv can hold; remove a carriage return or one kind of quote`,
        }),
      ),
    onSuccess: Effect.succeed,
  });
  const repo = yield* githubRepo();
  return {
    repo,
    args: ["--config", CI_STACK, "--stage", stage],
    env: {
      RIGGING_STAGE_ENV: stageEnv,
      RIGGING_CI_REPO: repo,
      ...(yield* githubToken()),
    },
  };
});

/**
 * Runs from a laptop. Deploys the CI stack, which mints the stage's account-owned deploy token
 * and writes its repository secret from `.env.<stage>`, then dispatches the deploy workflow on
 * the stage's branch and follows the run. Every write converges, so rerunning it is safe.
 */
export const up = Effect.fn("DeployedStage.up")(function* (
  stage: Deployed,
  options: { readonly dryRun: boolean; readonly confirmed: boolean },
) {
  const variables = yield* readStageFile(stage);
  const names = variables.map(({ name }) => name).join(", ");
  yield* Console.log(`${stage}: .env.${stage} holds ${names}`);
  const credentials = stageS3Credentials(app().s3Credentials, stage);
  if (credentials.length > 0)
    yield* Console.log(
      `${stage}: rigging mints S3 credentials ${credentials.map(({ variable, access, bucketName }) => `${variable} (${access} on ${bucketName})`).join(", ")}`,
    );
  if (!options.dryRun && stage === "production" && !options.confirmed)
    return yield* new StageError({
      message:
        "up production writes production's token and secret only with --confirm production",
    });
  const ci = yield* ciStack(stage, variables);
  yield* requireWorkflow(stage);
  if (options.dryRun) {
    yield* alchemy(["plan", ...ci.args], "check", ci.env);
    yield* Console.log(
      `${stage}: up would deploy ${app().name}-ci as planned, then dispatch ${WORKFLOW} on ${branchOf(stage)} and follow the run`,
    );
    return;
  }
  yield* alchemy(["deploy", ...ci.args, "--yes"], "up", ci.env);
  const run = yield* dispatch(ci.repo, stage);
  yield* Console.log(
    `${stage}: up; run ${String(run.databaseId)} deployed ${branchOf(stage)}`,
  );
});

const valuesOf = (variables: readonly StageVariable[]) =>
  Record.fromIterableWith(variables, ({ name, value }) => [
    name,
    Redacted.value(value),
  ]);

const alchemyEnv = (
  values: Record.ReadonlyRecord<string, string | undefined>,
  run: StageRun,
) => ({ ...values, [STAGE_RUN]: run });

const alchemy = Effect.fn("DeployedStage.alchemy")(function* (
  args: readonly string[],
  run: StageRun,
  values: Record.ReadonlyRecord<string, string | undefined> = {},
) {
  const exitCode = yield* exitCodeOf("alchemy", args, alchemyEnv(values, run));
  if (exitCode !== ChildProcessSpawner.ExitCode(0))
    return yield* new StageError({
      message: `alchemy ${args.join(" ")} exited ${String(exitCode)}`,
    });
});

const STAGE_ENV = "RIGGING_STAGE_ENV";

const escapeCommandData = (value: string) =>
  value.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");

/**
 * GitHub Actions' `add-mask` command for each value, then for each line of a multi-line one: the
 * runner masks the log line by line. Escaped as `@actions/core` escapes command data.
 */
const maskCommands = (values: readonly string[]): readonly string[] =>
  Array.dedupe(values.flatMap((value) => [value, ...value.split(/\r?\n/u)]))
    .filter((value) => value !== "")
    .map((value) => `::add-mask::${escapeCommandData(value)}`);

const S3CredentialsSecret = Schema.fromJsonString(
  Schema.Struct({ secretAccessKey: Schema.NonEmptyString }),
);

/**
 * The stage's S3 credentials in `values`, each with its value and the secret access key inside it.
 * Each one `package.json`'s `rigging.s3Credentials` declares for `stage` must be there, as `up`
 * writes it.
 */
const s3CredentialVariables = Effect.fn("DeployedStage.s3CredentialVariables")(
  function* (stage: Deployed, values: Record.ReadonlyRecord<string, string>) {
    const names = stageS3Credentials(app().s3Credentials, stage).map(
      ({ variable }) => variable,
    );
    const missing = names.filter((name) => !values[name]);
    if (missing.length > 0)
      return yield* new StageError({
        message: `${STAGE_ENV} lacks ${missing.join(", ")}, which package.json's rigging.s3Credentials declares for ${stage}; run vp run stage up ${stage}`,
      });
    return yield* Effect.forEach(names, (name) => {
      const value = values[name] ?? "";
      return Schema.decodeUnknownEffect(S3CredentialsSecret)(value).pipe(
        Effect.map(({ secretAccessKey }) => ({ name, value, secretAccessKey })),
        Effect.mapError(
          () =>
            new StageError({
              message: `${STAGE_ENV} holds ${name}, which is not S3 credentials; run vp run stage up ${stage}`,
            }),
        ),
      );
    });
  },
);

/**
 * The CI entry point: deploys `stage` with the dotenv in {@link STAGE_ENV}: the Cloudflare
 * credentials, the S3 credentials `package.json`'s `rigging.s3Credentials` declares, then the
 * app's fields, validated against {@link STAGE_ENV_MODULE}. Before anything else prints, it masks
 * the API token, each S3 credential and its secret access key, and each secret field's value in
 * the log; plain fields and the account id stay readable. The guard admits it only in GitHub
 * Actions on the stage's branch.
 */
export const deploy = Effect.fn("DeployedStage.deploy")(function* (
  stage: Deployed,
) {
  const file = parseDotenv(
    yield* Config.String(STAGE_ENV).pipe(Config.withDefault(""), Effect.orDie),
  );
  if (Record.isEmptyRecord(file))
    return yield* new StageError({
      message: `${STAGE_ENV} is unset or holds no variables; it holds ${stage}'s dotenv, which the workflow passes from the repository secret`,
    });
  const {
    CLOUDFLARE_API_TOKEN: apiToken,
    CLOUDFLARE_ACCOUNT_ID: accountId,
    ...values
  } = file;
  if (!apiToken || !accountId)
    return yield* new StageError({
      message: `${STAGE_ENV} lacks ${[
        ...(apiToken ? [] : ["CLOUDFLARE_API_TOKEN"]),
        ...(accountId ? [] : ["CLOUDFLARE_ACCOUNT_ID"]),
      ].join(" and ")}, the Cloudflare credentials alchemy deploys with`,
    });
  const fields = yield* loadStageFields();
  yield* requireNoS3CredentialClash(fields, {}, STAGE_ENV);
  const s3Credentials = yield* s3CredentialVariables(stage, values);
  const variables = yield* stageVariables(
    fields,
    Record.filter(values, (_, name) => !Record.has(app().s3Credentials, name)),
    STAGE_ENV,
  );
  yield* Console.log(
    maskCommands([
      apiToken,
      ...s3Credentials.flatMap(({ value, secretAccessKey }) => [
        value,
        secretAccessKey,
      ]),
      ...variables
        .filter(({ secret }) => secret)
        .map(({ value }) => Redacted.value(value)),
    ]).join("\n"),
  );
  yield* alchemy(["deploy", "--stage", stage, "--yes"], "deploy", {
    ...valuesOf(variables),
    ...Record.fromIterableWith(s3Credentials, ({ name, value }) => [
      name,
      value,
    ]),
    CLOUDFLARE_API_TOKEN: apiToken,
    CLOUDFLARE_ACCOUNT_ID: accountId,
    [STAGE_ENV]: undefined,
  });
});

/** Without `--detailed`, `alchemy plan` names resources only, never values. */
const plan = Effect.fn("DeployedStage.plan")(function* (
  args: readonly string[],
  values: Record.ReadonlyRecord<string, string | undefined>,
) {
  const failed = () => new StageError({ message: "cannot run alchemy plan" });
  const { stdout, stderr, exitCode } = yield* capture(
    ChildProcess.make("alchemy", ["plan", ...args], {
      cwd: app().root,
      stdin: "ignore",
      env: { ...alchemyEnv(values, "check"), NO_COLOR: "1" },
      extendEnv: true,
    }),
  ).pipe(Effect.mapError(failed));
  const output = `${stdout}${stderr}`;
  if (exitCode === ChildProcessSpawner.ExitCode(0)) return Option.some(output);
  yield* Console.error(output.trimEnd().split("\n").slice(-20).join("\n"));
  return Option.none<string>();
});

/**
 * Whether an `alchemy plan` changes nothing. Alchemy summarizes a plan in one line, `Plan: no
 * changes` when every resource and binding is unchanged and no action runs, after its log prefix
 * `[<time>] <LEVEL>: `.
 *
 * @see `formatPlanLines` in Alchemy's `src/Cli/LoggingCli.ts` and `prettyLine` in `src/Util/ConsoleSink.ts`
 */
export const plansNoChanges = (output: string) =>
  /^(?:\[[\d:.]+\] [A-Z]+: )?Plan: no changes$/mu.test(
    stripVTControlCharacters(output),
  );

export const runProblem = (
  stage: Deployed,
  repo: string,
  latest: Option.Option<DeployRun>,
): Option.Option<string> =>
  Option.match(latest, {
    onNone: () =>
      Option.some(
        `no ${WORKFLOW} run on ${branchOf(stage)}; run vp run stage up ${stage}`,
      ),
    onSome: ({ databaseId, status, conclusion }) =>
      status !== "completed" || conclusion === "success"
        ? Option.none()
        : Option.some(
            `the latest run ${String(databaseId)} ended ${conclusion}; read gh run view ${String(databaseId)} --repo ${repo} --log-failed`,
          ),
  });

const describeRun = ({ databaseId, headSha, status, conclusion }: DeployRun) =>
  `run ${String(databaseId)} of ${headSha} ${status === "completed" ? conclusion : status}`;

/**
 * Stand-ins for the stage's S3 credentials, which only the repository secret holds, so the app's
 * plan can read each variable: the real endpoint and bucket with a placeholder key.
 */
const s3CredentialPlaceholders = Effect.fn(
  "DeployedStage.s3CredentialPlaceholders",
)(function* (stage: Deployed) {
  const credentials = stageS3Credentials(app().s3Credentials, stage);
  if (credentials.length === 0) return {};
  const account = yield* accountId;
  return Record.fromIterableWith(credentials, ({ variable, bucketName }) => [
    variable,
    s3CredentialsValue(account, bucketName, {
      id: "rigging-check",
      value: "rigging-check",
    }),
  ]);
});

export const check = Effect.fn("DeployedStage.check")(function* (
  stage: Deployed,
) {
  const variables = yield* readStageFile(stage);
  const problems = Option.toArray(yield* workflowProblem(stage));
  const ci = yield* ciStack(stage, variables);
  const ciPlan = yield* plan(ci.args, ci.env);
  if (Option.isNone(ciPlan))
    problems.push(`the plan of ${app().name}-ci fails`);
  else if (!plansNoChanges(ciPlan.value))
    problems.push(
      `${app().name}-ci differs from .env.${stage} or rigging's token; run vp run stage up ${stage}`,
    );
  if (
    Option.isNone(
      yield* plan(["--stage", stage], {
        ...valuesOf(variables),
        ...(yield* s3CredentialPlaceholders(stage)),
      }),
    )
  )
    problems.push("the plan fails");
  const latest = Array.head(yield* listDeployRuns(ci.repo, stage, []));
  if (Option.isSome(latest))
    yield* Console.log(
      `${stage}: ${describeRun(latest.value)}${latest.value.status === "completed" ? "" : `; wait for it with vp run stage wait ${stage}`}`,
    );
  problems.push(...Option.toArray(runProblem(stage, ci.repo, latest)));
  if (problems.length > 0)
    return yield* new StageError({
      message: `${stage}: ${problems.join("; ")}`,
    });
  yield* Console.log(
    `${stage}: the workflow is rigging's, ${app().name}-ci matches .env.${stage} and the plan succeeds`,
  );
});

/**
 * Runs `alchemy state` on the Cloudflare store, read only. `--no-input` makes a prompt, such as an
 * offer to upgrade the store, fail instead of waiting. `--log-level none` leaves stdout the answer
 * alone. `state cat` prints a row's secrets decrypted, so stdout never reaches an error or the
 * console.
 */
const alchemyState = Effect.fn("DeployedStage.alchemyState")(function* (
  args: readonly string[],
) {
  const { stdout, stderr, exitCode } = yield* capture(
    ChildProcess.make(
      "alchemy",
      [
        "state",
        ...args,
        "--backend",
        "cloudflare",
        "--no-input",
        "--log-level",
        "none",
      ],
      { cwd: app().root, stdin: "ignore" },
    ),
  ).pipe(
    Effect.mapError(
      () => new StageError({ message: "cannot run alchemy state" }),
    ),
  );
  if (exitCode !== ChildProcessSpawner.ExitCode(0))
    return yield* new StageError({
      message: `alchemy state ${args.join(" ")} exited ${String(exitCode)}: ${stderr.trim()}`,
    });
  return stdout;
});

const readStateRows = (stack: string, stage: Deployed) =>
  alchemyState(["ls", `${stack}/${stage}`, "-r"]).pipe(
    Effect.map((stdout) =>
      stdout
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line !== ""),
    ),
    Effect.catchIf(
      (error) => error.message.includes("path does not exist"),
      () => Effect.succeed([]),
    ),
  );

const readResource = (row: string) =>
  alchemyState(["cat", row]).pipe(
    Effect.flatMap(decodeJson(StateRow, `alchemy state cat ${row}`)),
    Effect.map(resourceOf),
  );

const listDurableObjectNamespaces = cf([
  "durable-objects",
  "namespaces",
  "list",
]).pipe(
  Effect.flatMap(
    decodeJson(
      Schema.Array(
        Schema.Struct({
          name: Schema.String,
          script: Schema.optional(Schema.NullOr(Schema.String)),
        }),
      ),
      "cf durable-objects namespaces list",
    ),
  ),
  Effect.map(
    Array.map(({ name, script }): DurableObjectNamespace => ({
      name,
      script: script ?? null,
    })),
  ),
);

const listCustomDomains = cloudflareResult(
  "read the Workers custom domains",
  Schema.Array(
    Schema.Struct({ hostname: Schema.String, service: Schema.String }),
  ),
  (api) => HttpClientRequest.get(`${api}/workers/domains`),
).pipe(Effect.map((result): readonly CustomDomain[] => result));

/** `cf` exits 1 with error 7404, a 404, when the account has no such database. */
const databaseExists = (id: string) =>
  runCommand("cf", ["d1", "get", id]).pipe(
    Effect.as(true),
    Effect.catchIf(
      (error) =>
        error.message.includes("7404") ||
        error.message.includes("404 Not Found"),
      () => Effect.succeed(false),
    ),
    Effect.mapError((error) => new StageError({ message: error.message })),
  );

const listApiTokens = cloudflareList(
  "read the account's API tokens",
  Schema.Struct({ name: Schema.String }),
  (api) => `${api}/tokens`,
).pipe(Effect.map(Array.map(({ name }) => name)));

const listSecrets = (repo: string) =>
  gh(["secret", "list", "--repo", repo, "--json", "name"]).pipe(
    Effect.flatMap(
      decodeJson(
        Schema.Array(Schema.Struct({ name: Schema.String })),
        "gh secret list",
      ),
    ),
    Effect.map(Array.map(({ name }) => name)),
  );

const readInventory = Effect.fn("DeployedStage.readInventory")(function* (
  stage: Deployed,
  withCi: boolean,
) {
  const rows = yield* readStateRows(app().name, stage);
  const output = `${app().name}/${stage}/output`;
  const resources = yield* Effect.forEach(
    rows.filter((row) => row !== output),
    readResource,
  );
  const website = workerNameOf(app().name, stage, "website");
  const ci = `${app().name}-ci`;
  const inventory: Inventory = {
    stage,
    rows,
    resources,
    durableObjectNamespaces: [],
    website: (yield* workerExists(website))
      ? Option.some(website)
      : Option.none(),
    ci: withCi
      ? Option.some({
          stack: ci,
          rows: yield* readStateRows(ci, stage),
          token: deployTokenOf(app().name, stage),
          secret: secretOf(stage),
        })
      : Option.none(),
  };
  const owned = ownedBy(workerNamesOf(inventory));
  return {
    ...inventory,
    durableObjectNamespaces: (yield* listDurableObjectNamespaces)
      .filter(owned)
      .map(({ name }) => name),
  };
});

const observe = Effect.fn("DeployedStage.observe")(function* (
  inventory: Inventory,
  repo: string,
) {
  const databases = inventory.resources.flatMap((resource) =>
    resource._tag === "Database" ? [resource.id] : [],
  );
  const ci = Option.getOrUndefined(inventory.ci);
  return {
    rows: [
      ...(yield* readStateRows(app().name, inventory.stage)),
      ...(ci === undefined
        ? []
        : yield* readStateRows(ci.stack, inventory.stage)),
    ],
    workers: yield* Effect.filter(workerNamesOf(inventory), workerExists),
    databases: yield* Effect.filter(databases, databaseExists),
    durableObjectNamespaces: yield* listDurableObjectNamespaces,
    customDomains: yield* listCustomDomains,
    apiTokens: ci === undefined ? [] : yield* listApiTokens,
    secrets: ci === undefined ? [] : yield* listSecrets(repo),
  } satisfies Observed;
});

const requireNoUnfinishedRun = Effect.fn(
  "DeployedStage.requireNoUnfinishedRun",
)(function* (repo: string, stage: Deployed) {
  const running = (yield* listDeployRuns(repo, stage, [])).find(
    ({ status }) => status !== "completed",
  );
  if (running !== undefined)
    return yield* new StageError({
      message: `${WORKFLOW} run ${String(running.databaseId)} on ${branchOf(stage)} is ${running.status}, and its deploy would race the destroy; wait for it with gh run watch ${String(running.databaseId)} --repo ${repo}, then rerun`,
    });
});

export const destroy = Effect.fn("DeployedStage.destroy")(function* (
  stage: Deployed,
  options: {
    readonly dryRun: boolean;
    readonly run: Extract<StageRun, "destroy" | "reset">;
  },
) {
  const inventory = yield* readInventory(stage, options.run === "destroy");
  yield* Console.log(describeInventory(inventory));
  const repo = yield* githubRepo();
  yield* requireNoUnfinishedRun(repo, stage);
  if (options.dryRun) {
    yield* Console.log(
      `${stage}: destroy would\n${destroySteps(inventory)
        .map((step) => `  - ${step}`)
        .join("\n")}`,
    );
    return;
  }
  const ciRows = Option.match(inventory.ci, {
    onNone: () => [],
    onSome: ({ rows }) => rows,
  });
  const ciEnv = ciRows.length > 0 ? yield* githubToken() : {};
  if (inventory.rows.length > 0)
    yield* alchemy(["destroy", "--stage", stage, "--yes"], options.run);
  if (ciRows.length > 0)
    yield* alchemy(
      ["destroy", "--config", CI_STACK, "--stage", stage, "--yes"],
      options.run,
      ciEnv,
    );
  const left = leftovers(inventory, yield* observe(inventory, repo));
  if (left.length > 0)
    return yield* new StageError({
      message: `${stage}: the destroy left ${left.map(describeLeftover).join("; ")}; rerun to retry`,
    });
  yield* Console.log(`${stage}: nothing left`);
});

export const reset = Effect.fn("DeployedStage.reset")(function* (
  stage: ResettableDeployed,
) {
  yield* requireWorkflow(stage);
  yield* destroy(stage, { dryRun: false, run: "reset" });
  const run = yield* dispatch(yield* githubRepo(), stage);
  yield* Console.log(
    `${stage}: reset; run ${String(run.databaseId)} deployed ${branchOf(stage)}`,
  );
});

/** Writes the deploy workflow for the app's `rigging.deployPathsIgnore`; rerunning it is safe. */
export const writeWorkflow = Effect.fn("DeployedStage.writeWorkflow")(
  function* () {
    const fs = yield* FileSystem.FileSystem;
    const file = path.join(app().root, WORKFLOW_PATH);
    yield* fs.makeDirectory(path.dirname(file), { recursive: true });
    yield* fs.writeFileString(file, workflowText(app().deployPathsIgnore));
    yield* Console.log(
      `wrote ${WORKFLOW_PATH}; commit it and push it to main, then production`,
    );
  },
  Effect.mapError(
    () => new StageError({ message: `cannot write ${WORKFLOW_PATH}` }),
  ),
);

const toUserError = (error: StageError) =>
  new CliError.UserError({ cause: error, userMessage: error.message });

const stageArgument = Argument.Literals("stage", Deployed.literals).pipe(
  Argument.withDescription("staging or production"),
);

const upCommand = Command.make(
  "up",
  {
    stage: stageArgument,
    dryRun: Flag.Boolean("dry-run").pipe(
      Flag.withDescription(
        "Plan the CI stack and print what up would do, names only",
      ),
      Flag.withDefault(false),
    ),
    confirm: Flag.String("confirm").pipe(
      Flag.withDescription("production, to let up write production"),
      Flag.optional,
    ),
  },
  ({ stage, dryRun, confirm }) =>
    up(stage, {
      dryRun,
      confirmed: Option.contains(confirm, "production"),
    }).pipe(Effect.mapError(toUserError)),
).pipe(
  Command.withDescription(
    `Make GitHub Actions deploy the stage from .env.<stage>, once origin's stage branch and main hold ${WORKFLOW_PATH}: deploy the CI stack <app>-ci, which keeps the stage's account-owned API token, rigging <app> <stage>, and its repository secret, then dispatch the workflow on the stage's branch and follow the run.`,
  ),
);

const checkCommand = Command.make(
  "check",
  { stage: stageArgument },
  ({ stage }) => check(stage).pipe(Effect.mapError(toUserError)),
).pipe(
  Command.withDescription(
    `Read only: whether origin's stage branch and main hold rigging's ${WORKFLOW_PATH}, the CI stack <app>-ci plans no change from .env.<stage>, the app's plan succeeds, and the latest ${WORKFLOW} run succeeded or is still running.`,
  ),
);

const waitCommand = Command.make(
  "wait",
  { stage: stageArgument },
  ({ stage }) => wait(stage).pipe(Effect.mapError(toUserError)),
).pipe(
  Command.withDescription(
    `Read only: wait for the ${WORKFLOW} run of the stage's branch head on origin to finish, print its id if it succeeded, and fail otherwise.`,
  ),
);

const deployCommand = Command.make(
  "deploy",
  { stage: stageArgument },
  ({ stage }) => deploy(stage).pipe(Effect.mapError(toUserError)),
).pipe(
  Command.withDescription(
    `CI only: deploy the stage with the dotenv in ${STAGE_ENV}, masking each value in the log first. Runs only in GitHub Actions on the stage's branch.`,
  ),
);

const workflowCommand = Command.make("workflow", {}, () =>
  writeWorkflow().pipe(Effect.mapError(toUserError)),
).pipe(
  Command.withDescription(
    `Write ${WORKFLOW_PATH}, which deploys main to staging and production to production in GitHub Actions, skipping a push that changes only files package.json's rigging.deployPathsIgnore matches.`,
  ),
);

const resetCommand = Command.make(
  "reset",
  {
    stage: Argument.Literals("stage", ResettableDeployed.literals).pipe(
      Argument.withDescription("staging; production is never reset"),
    ),
    confirm: Flag.String("confirm").pipe(
      Flag.withDescription(
        "The stage again, to confirm its data is to be deleted",
      ),
    ),
  },
  ({ stage, confirm }) =>
    (confirm === stage
      ? reset(stage).pipe(Effect.provide(FetchHttpClient.layer))
      : Effect.fail(
          new StageError({
            message: `--confirm must repeat the stage, ${stage}`,
          }),
        )
    ).pipe(Effect.mapError(toUserError)),
).pipe(
  Command.withDescription(
    `Destroy staging's app stack, deleting its D1 and Durable Object data and keeping its token and secret, then dispatch ${WORKFLOW} on main and follow the run.`,
  ),
);

const destroyCommand = Command.make(
  "destroy",
  {
    stage: stageArgument,
    confirm: Flag.String("confirm").pipe(
      Flag.withDescription(
        "The stage's Website Worker name, <app>-website-<stage>, to confirm the stage and its data are to be deleted",
      ),
    ),
    dryRun: Flag.Boolean("dry-run").pipe(
      Flag.withDescription(
        "Read and print what the stage holds and what destroy would do, names only",
      ),
      Flag.withDefault(false),
    ),
  },
  ({ stage, confirm, dryRun }) =>
    Option.match(confirmationRefusal(app().name, stage, confirm), {
      onSome: (message) => Effect.fail(new StageError({ message })),
      onNone: () =>
        destroy(stage, { dryRun, run: "destroy" }).pipe(
          Effect.provide(FetchHttpClient.layer),
        ),
    }).pipe(Effect.mapError(toUserError)),
).pipe(
  Command.withDescription(
    "Destroy a deployed stage, production included, with its D1 and Durable Object data: alchemy destroy the app stack, then the CI stack <app>-ci, which revokes the stage's API token and deletes its repository secret, then fail naming anything left. Refuses while a deploy run is unfinished. Rerun to converge.",
  ),
);

export const command = Command.make("stage").pipe(
  Command.withDescription(
    "Set up, deploy, check, wait on, reset and destroy staging and production.",
  ),
  Command.withSubcommands([
    upCommand,
    workflowCommand,
    deployCommand,
    checkCommand,
    waitCommand,
    resetCommand,
    destroyCommand,
  ]),
);
