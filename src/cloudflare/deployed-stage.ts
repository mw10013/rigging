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
import * as Equal from "effect/Equal";
import * as FileSystem from "effect/FileSystem";
import * as HashSet from "effect/HashSet";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Match from "effect/Match";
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
  runningBuild,
  StateRow,
  type Website,
  workerNamesOf,
} from "./teardown.ts";
import { WORKFLOW, WORKFLOW_PATH, workflowText } from "./workflow.ts";

class StageError extends Schema.TaggedError<StageError>()("StageError", {
  message: Schema.String,
}) {}

export const STAGE_ENV_MODULE = "stacks/stage-env.ts";

const websiteOf = (stage: Deployed) =>
  workerNameOf(app().name, stage, "website");

/** A secret's value reads back `null`, so only its name and secrecy are decoded. */
const Variables = Schema.Record(
  Schema.String,
  Schema.Struct({ is_secret: Schema.Boolean }),
);
type Variables = typeof Variables.Type;

export const BuildConfig = Schema.Struct({
  git_repository: Schema.Struct({
    repo_name: Schema.String,
    branch: Schema.String,
  }),
  production_settings: Schema.Struct({
    build_token_uuid: Schema.String,
    build_command: Schema.String,
    deploy_command: Schema.String,
    root_directory: Schema.String,
    path_includes: Schema.Array(Schema.String),
    path_excludes: Schema.Array(Schema.String),
    build_caching_enabled: Schema.Boolean,
    environment_variables: Variables,
  }),
  previews_enabled: Schema.Boolean,
});
export type BuildConfig = typeof BuildConfig.Type;

/** Builds drops the paths `pathExcludes` matches before it matches includes, and builds a push of no files, 3000+ files or 20+ commits regardless. */
export const canonicalBuild = (
  stage: Deployed,
  buildTokenUuid: string | null,
  pathExcludes: readonly string[],
) => ({
  branch: branchOf(stage),
  previews_enabled: false,
  production_settings: {
    build_token_uuid: buildTokenUuid,
    build_command: "",
    deploy_command: `pnpm exec vp run deploy:${stage}`,
    root_directory: "/",
    path_includes: ["*"],
    path_excludes: pathExcludes,
    build_caching_enabled: false,
  },
});
export type CanonicalBuild = ReturnType<typeof canonicalBuild>;

export const buildDrift = (
  config: BuildConfig,
  canonical: CanonicalBuild,
): readonly string[] => [
  ...Record.keys(canonical.production_settings).filter(
    (key) =>
      !Equal.equals(
        config.production_settings[key],
        canonical.production_settings[key],
      ),
  ),
  ...(config.git_repository.branch === canonical.branch ? [] : ["branch"]),
  ...(config.previews_enabled === canonical.previews_enabled
    ? []
    : ["previews_enabled"]),
];

export type BuildStep =
  | { readonly _tag: "Create" }
  | { readonly _tag: "Update"; readonly settings: readonly string[] }
  | { readonly _tag: "Delete"; readonly repoName: string };

/** Builds' update cannot change a configuration's repository. */
export const buildPlan = (
  canonical: CanonicalBuild,
  repoName: string,
  config: Option.Option<BuildConfig>,
): readonly BuildStep[] => {
  if (Option.isNone(config)) return [{ _tag: "Create" }];
  const found = config.value.git_repository.repo_name;
  if (found !== repoName)
    return [{ _tag: "Delete", repoName: found }, { _tag: "Create" }];
  const settings = buildDrift(config.value, canonical);
  return settings.length > 0 ? [{ _tag: "Update", settings }] : [];
};

const describeStep = (stage: Deployed) =>
  Match.typeTags<BuildStep, string>()({
    Create: () => `create the ${stage} build configuration`,
    Update: ({ settings }) =>
      `update ${settings.join(", ")} on the ${stage} build configuration`,
    Delete: ({ repoName }) =>
      `delete the ${stage} build configuration, which builds ${repoName}`,
  });

const Policies = Schema.Array(
  Schema.Struct({
    effect: Schema.String,
    resources: Schema.Record(Schema.String, Schema.Unknown),
    permission_groups: Schema.Array(Schema.Struct({ id: Schema.String })),
  }),
);
export type Policies = typeof Policies.Type;

export interface ObservedBuildToken {
  readonly record: Option.Option<{
    readonly uuid: string;
    readonly tokenId: string;
  }>;
  readonly apiTokens: readonly {
    readonly id: string;
    readonly policies: Policies;
  }[];
}

export type BuildTokenStep =
  | { readonly _tag: "Keep"; readonly uuid: string }
  | { readonly _tag: "Update"; readonly uuid: string; readonly tokenId: string }
  | {
      readonly _tag: "Create";
      readonly deadRecord: Option.Option<string>;
      readonly strayTokens: readonly string[];
    };

const grantsOf = (policies: Policies) =>
  HashSet.fromIterable(
    policies.flatMap(({ effect, resources, permission_groups }) =>
      Record.toEntries(resources).flatMap(([resource, scope]) =>
        permission_groups.map(
          ({ id }) => `${effect} ${resource} ${JSON.stringify(scope)} ${id}`,
        ),
      ),
    ),
  );

export const buildTokenPlan = (
  observed: ObservedBuildToken,
  wanted: Policies,
): BuildTokenStep =>
  Option.match(
    Option.flatMap(observed.record, (record) =>
      Option.map(
        Array.findFirst(observed.apiTokens, ({ id }) => id === record.tokenId),
        ({ policies }) => ({ record, policies }),
      ),
    ),
    {
      onNone: () => ({
        _tag: "Create",
        deadRecord: Option.map(observed.record, ({ uuid }) => uuid),
        strayTokens: observed.apiTokens.map(({ id }) => id),
      }),
      onSome: ({ record, policies }) =>
        Equal.equals(grantsOf(policies), grantsOf(wanted))
          ? { _tag: "Keep", uuid: record.uuid }
          : { _tag: "Update", uuid: record.uuid, tokenId: record.tokenId },
    },
  );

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

export const staleVariables = (
  variables: readonly StageVariable[],
  existing: Variables,
): readonly string[] =>
  Record.keys(existing).filter(
    (name) => !variables.some((variable) => variable.name === name),
  );

/** Compares by name and secrecy only: a secret's value cannot be read back. */
export const variableProblems = (
  variables: readonly StageVariable[],
  existing: Variables,
): readonly string[] => [
  ...variables.flatMap(({ name, secret }) => {
    const found = existing[name];
    if (found === undefined) return [`the build configuration lacks ${name}`];
    if (found.is_secret !== secret)
      return [
        `the build configuration holds ${name} as ${found.is_secret ? "a secret" : "plain"}`,
      ];
    return [];
  }),
  ...staleVariables(variables, existing).map(
    (name) =>
      `the build configuration holds ${name}, which the file does not set`,
  ),
];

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
  return yield* stageVariables(fields, parseDotenv(text), name);
});

const findTag = Effect.fn("DeployedStage.findTag")(function* (name: string) {
  const scripts = yield* cf([
    "workers",
    "scripts",
    "search",
    "--name",
    name,
  ]).pipe(
    Effect.flatMap(
      decodeJson(
        Schema.Array(
          Schema.Struct({ id: Schema.String, script_name: Schema.String }),
        ),
        "cf workers scripts search",
      ),
    ),
  );
  return Option.map(
    Array.findFirst(scripts, (script) => script.script_name === name),
    (script) => script.id,
  );
});

/** `cf` exits 1 with error 12040, a 404, when Builds has no configuration for the Worker. */
export const readBuildConfig = Effect.fn("DeployedStage.readBuildConfig")(
  function* (tag: string) {
    const output = yield* runCommand("cf", [
      "builds",
      "workers",
      "get",
      tag,
    ]).pipe(
      Effect.map(Option.some),
      Effect.catchIf(
        (error) =>
          error.message.includes("12040") ||
          error.message.includes("404 Not Found"),
        () => Effect.succeedNone,
      ),
      Effect.mapError((error) => new StageError({ message: error.message })),
    );
    if (Option.isNone(output)) return Option.none<BuildConfig>();
    return Option.some(
      yield* decodeJson(BuildConfig, "cf builds workers get")(output.value),
    );
  },
);

const git = (args: readonly string[]) =>
  runCommand("git", ["-C", app().root, ...args]).pipe(
    Effect.map((output) => output.trim()),
    Effect.mapError((error) => new StageError({ message: error.message })),
  );

const githubRepo = Effect.fn("DeployedStage.githubRepo")(function* () {
  const url = yield* git(["remote", "get-url", "origin"]);
  const match = /github\.com[:/](?<owner>[^/]+)\/(?<name>.+?)(?:\.git)?$/u.exec(
    url,
  );
  if (match === null)
    return yield* new StageError({
      message: `origin is not a GitHub repository: ${url}`,
    });
  return { owner: match.groups?.owner ?? "", name: match.groups?.name ?? "" };
});

const readPlan = Effect.fn("DeployedStage.readPlan")(function* (
  stage: Deployed,
  tag: Option.Option<string>,
  buildToken: Option.Option<string>,
) {
  const canonical = canonicalBuild(
    stage,
    Option.getOrNull(buildToken),
    app().deployPathsIgnore,
  );
  const repo = yield* githubRepo();
  const config = Option.isSome(tag)
    ? yield* readBuildConfig(tag.value)
    : Option.none<BuildConfig>();
  return {
    canonical,
    repo,
    config,
    steps: buildPlan(canonical, repo.name, config),
  };
});

const CLOUDFLARE_API = "https://api.cloudflare.com/client/v4";
const CLOUDFLARE_USER_API = `${CLOUDFLARE_API}/user`;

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
          message: `${name} is not set; stage calls the Cloudflare API with CLOUDFLARE_API_TOKEN, a user API token, on CLOUDFLARE_ACCOUNT_ID`,
        }),
    ),
  );

const accountId = cloudflareEnv(
  Config.NonEmptyString("CLOUDFLARE_ACCOUNT_ID"),
  "CLOUDFLARE_ACCOUNT_ID",
);

const isSuccess = (status: number) => status >= 200 && status < 300;

const isGone = (status: number) => isSuccess(status) || status === 404;

const cloudflareApi = Effect.fn("DeployedStage.cloudflareApi")(function* (
  what: string,
  request: (account: string) => HttpClientRequest.HttpClientRequest,
  accepts: (status: number) => boolean = isSuccess,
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
  if (accepts(response.status)) return response;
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

export const buildTokenGrants = (account: string, user: string) =>
  [
    {
      scope: "com.cloudflare.api.account",
      resource: `com.cloudflare.api.account.${account}`,
      names: [
        "AI Search Write",
        "Connectivity Directory Read",
        "Connectivity Directory Bind",
        "Workers Containers Write",
        "Secrets Store Write",
        "Browser Run Write",
        "AI Gateway Run",
        "Pipelines Write",
        "AI Gateway Write",
        "AI Gateway Read",
        "Workers AI Write",
        "Queues Write",
        "Vectorize Write",
        "Hyperdrive Write",
        "Cloudchamber Write",
        "D1 Write",
        "Workers R2 Storage Write",
        "Access: Organizations, Identity Providers, and Groups Read",
        "Workers KV Storage Write",
        "Workers Scripts Write",
        "Account Settings Read",
        "Access: Apps and Policies Write",
      ],
    },
    {
      scope: "com.cloudflare.api.account.zone",
      resource: "com.cloudflare.api.account.zone.*",
      names: ["Workers Routes Write", "SSL and Certificates Write"],
    },
    {
      scope: "com.cloudflare.api.user",
      resource: `com.cloudflare.api.user.${user}`,
      names: ["Memberships Read", "User Details Read"],
    },
  ] as const;

const buildTokenName = () => `rigging ${app().name}`;

const wantedPolicies = Effect.fn("DeployedStage.wantedPolicies")(function* (
  name: string,
) {
  const account = yield* accountId;
  const groups = yield* cloudflareResult(
    `read the permission groups of the build token ${name}`,
    Schema.Array(
      Schema.Struct({
        id: Schema.String,
        name: Schema.String,
        scopes: Schema.Array(Schema.String),
      }),
    ),
    () =>
      HttpClientRequest.get(`${CLOUDFLARE_USER_API}/tokens/permission_groups`),
  );
  const user = yield* cloudflareResult(
    `read the user who owns the build token ${name}`,
    Schema.Struct({ id: Schema.String }),
    () => HttpClientRequest.get(CLOUDFLARE_USER_API),
  );
  const grants = buildTokenGrants(account, user.id);
  const groupOf = (scope: string, group: string) =>
    Array.findFirst(
      groups,
      (candidate) =>
        candidate.name === group && candidate.scopes.includes(scope),
    );
  const missing = grants.flatMap(({ scope, names }) =>
    names
      .filter((group) => Option.isNone(groupOf(scope, group)))
      .map((group) => `${group} (${scope})`),
  );
  if (missing.length > 0)
    return yield* new StageError({
      message: `the build token ${name} needs permissions Cloudflare does not offer: ${missing.join(", ")}`,
    });
  return grants.map(({ scope, resource, names }): Policies[number] => ({
    effect: "allow",
    resources: { [resource]: "*" },
    permission_groups: Array.getSomes(
      names.map((group) => groupOf(scope, group)),
    ).map(({ id }) => ({ id })),
  }));
});

const observeBuildToken = Effect.fn("DeployedStage.observeBuildToken")(
  function* (name: string) {
    const records = (yield* cloudflareList(
      `read the build token ${name}`,
      Schema.Struct({
        build_token_uuid: Schema.String,
        build_token_name: Schema.String,
        cloudflare_token_id: Schema.String,
      }),
      (account) => `${account}/builds/tokens`,
    )).filter(({ build_token_name }) => build_token_name === name);
    if (records.length > 1)
      return yield* new StageError({
        message: `Workers Builds holds ${String(records.length)} build tokens named ${name} (${records.map(({ build_token_uuid }) => build_token_uuid).join(", ")}); rigging owns one, so delete the others`,
      });
    const apiTokens = (yield* cloudflareList(
      `read the API token of the build token ${name}`,
      Schema.Struct({
        id: Schema.String,
        name: Schema.String,
        policies: Policies,
      }),
      () => `${CLOUDFLARE_USER_API}/tokens`,
    )).filter((token) => token.name === name);
    return {
      record: Option.map(
        Array.head(records),
        ({ build_token_uuid, cloudflare_token_id }) => ({
          uuid: build_token_uuid,
          tokenId: cloudflare_token_id,
        }),
      ),
      apiTokens,
    } satisfies ObservedBuildToken;
  },
);

const readBuildToken = Effect.fn("DeployedStage.readBuildToken")(function* () {
  const name = buildTokenName();
  const wanted = yield* wantedPolicies(name);
  return {
    name,
    wanted,
    step: buildTokenPlan(yield* observeBuildToken(name), wanted),
  };
});

const buildTokenOf = (step: BuildTokenStep) =>
  step._tag === "Create" ? Option.none<string>() : Option.some(step.uuid);

type BuildTokenWrite = Exclude<BuildTokenStep, { readonly _tag: "Keep" }>;

const tokenProblem = (name: string) =>
  Match.typeTags<BuildTokenWrite, string>()({
    Update: () => `the build token ${name}'s permissions differ from rigging's`,
    Create: () => `the build token ${name} does not exist`,
  });

/** Deletes the build configuration and its triggers and cancels its unfinished builds, not the Worker; a missing one is done. */
const deleteBuildConfig = (tag: string) =>
  cloudflareApi(
    `delete the build configuration on tag ${tag}`,
    (api) => HttpClientRequest.delete(`${api}/builds/workers/${tag}`),
    isGone,
  );

const requireBranchCheckout = Effect.fn("DeployedStage.requireBranchCheckout")(
  function* (stage: Deployed) {
    const branch = branchOf(stage);
    if ((yield* git(["status", "--porcelain"])) !== "")
      return yield* new StageError({
        message: `the first deploy of ${stage} ships this checkout, which has uncommitted changes; commit or stash them, then rerun`,
      });
    yield* git(["fetch", "origin", branch]);
    const head = yield* git(["rev-parse", "HEAD"]);
    const remote = yield* git(["rev-parse", `origin/${branch}`]);
    if (head !== remote)
      return yield* new StageError({
        message: `the first deploy of ${stage} ships this checkout, whose HEAD ${head} is not origin/${branch} ${remote}; check out ${branch} at origin/${branch} (git switch ${branch}, then git pull --ff-only if behind or git push if ahead), then rerun`,
      });
  },
);

const Build = Schema.Struct({
  build_uuid: Schema.String,
  status: Schema.String,
  build_outcome: Schema.NullOr(Schema.String),
});
type Build = typeof Build.Type;

const CommitBuilds = Schema.Array(
  Schema.Struct({
    ...Build.fields,
    build_trigger_metadata: Schema.Struct({ commit_hash: Schema.String }),
  }),
);

const BUILD_POLL = Duration.seconds(15);
const BUILD_TIMEOUT = Duration.minutes(30);

const logsOf = (build: Build) => `cf builds logs get ${build.build_uuid}`;

const isStopped = (build: Option.Option<Build>) =>
  Option.exists(build, ({ status }) => status === "stopped");

/** Polls until the build `poll` reads has stopped, and fails unless it succeeded. */
const awaitBuild = Effect.fn("DeployedStage.awaitBuild")(function* <
  A extends Build,
  R,
>(poll: Effect.Effect<Option.Option<A>, StageError, R>, missing: string) {
  const latest = yield* poll.pipe(
    Effect.repeat({ schedule: Schedule.spaced(BUILD_POLL), until: isStopped }),
    Effect.timeoutOrElse({ duration: BUILD_TIMEOUT, orElse: () => poll }),
  );
  if (Option.isNone(latest)) return yield* new StageError({ message: missing });
  const build = latest.value;
  if (build.status !== "stopped")
    return yield* new StageError({
      message: `build ${build.build_uuid} is still running; watch it with ${logsOf(build)}`,
    });
  if (build.build_outcome !== "success")
    return yield* new StageError({
      message: `build ${build.build_uuid} ended ${build.build_outcome ?? "without an outcome"}; read ${logsOf(build)}`,
    });
  return build;
});

const listBuilds = (tag: string, count: number) =>
  cf(["builds", "list", "--worker", tag, "--per-page", String(count)]).pipe(
    Effect.flatMap(decodeJson(CommitBuilds, "cf builds list")),
  );

/** Waits for the build of the commit at the head of the stage's branch on origin. */
export const wait = Effect.fn("DeployedStage.wait")(function* (
  stage: Deployed,
) {
  const tag = yield* findTag(websiteOf(stage));
  if (Option.isNone(tag))
    return yield* new StageError({
      message: `${websiteOf(stage)} does not exist; run vp run stage up ${stage}`,
    });
  const branch = branchOf(stage);
  const [commit = ""] = (yield* git(["ls-remote", "origin", branch])).split(
    /\s/u,
  );
  if (commit === "")
    return yield* new StageError({
      message: `origin has no branch ${branch}`,
    });
  yield* Console.error(`stage: waiting for the build of ${branch} ${commit}`);
  const done = yield* awaitBuild(
    listBuilds(tag.value, 10).pipe(
      Effect.map((builds) =>
        Array.findFirst(
          builds,
          (candidate) =>
            candidate.build_trigger_metadata.commit_hash === commit,
        ),
      ),
    ),
    `no build of ${branch} ${commit} started within ${Duration.format(BUILD_TIMEOUT)}; a push whose paths match no build filter starts none`,
  );
  yield* Console.log(done.build_uuid);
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

const DeployRun = Schema.Struct({
  databaseId: Schema.Number,
  url: Schema.String,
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
    "databaseId,url",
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

/** GitHub dispatches only a workflow that the default branch, main, holds. */
const requireWorkflow = Effect.fn("DeployedStage.requireWorkflow")(function* (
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
  if (problems.length > 0)
    return yield* new StageError({
      message: `${problems.join("; ")}. Run vp run stage workflow, commit the file and push it to ${branches.join(" and ")}, then rerun`,
    });
});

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
  if (!options.dryRun && stage === "production" && !options.confirmed)
    return yield* new StageError({
      message:
        "up production writes production's token and secret only with --confirm production",
    });
  const stageEnv = yield* Result.match(serializeDotenv(valuesOf(variables)), {
    onFailure: (unwritable) =>
      Effect.fail(
        new StageError({
          message: `.env.${stage} holds ${unwritable.join(", ")}, whose value no dotenv can hold; remove a carriage return or one kind of quote`,
        }),
      ),
    onSuccess: Effect.succeed,
  });
  yield* requireWorkflow(stage);
  const { owner, name } = yield* githubRepo();
  const repo = `${owner}/${name}`;
  const env = {
    RIGGING_STAGE_ENV: stageEnv,
    RIGGING_CI_REPO: repo,
    ...(yield* githubToken()),
  };
  const ciStack = ["--config", CI_STACK, "--stage", stage];
  if (options.dryRun) {
    yield* alchemy(["plan", ...ciStack], "check", env);
    yield* Console.log(
      `${stage}: up would deploy ${app().name}-ci as planned, then dispatch ${WORKFLOW} on ${branchOf(stage)} and follow the run`,
    );
    return;
  }
  yield* alchemy(["deploy", ...ciStack, "--yes"], "up", env);
  const run = yield* dispatch(repo, stage);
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

/**
 * The CI entry point: deploys `stage` with the dotenv in {@link STAGE_ENV}: the Cloudflare
 * credentials, then the app's fields, validated against {@link STAGE_ENV_MODULE}. Before anything
 * else prints, it masks the API token and each secret field's value in the log; plain fields and
 * the account id stay readable. The guard admits it only in GitHub Actions on the stage's branch.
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
  const variables = yield* stageVariables(
    yield* loadStageFields(),
    values,
    STAGE_ENV,
  );
  yield* Console.log(
    maskCommands([
      apiToken,
      ...variables
        .filter(({ secret }) => secret)
        .map(({ value }) => Redacted.value(value)),
    ]).join("\n"),
  );
  yield* alchemy(["deploy", "--stage", stage, "--yes"], "deploy", {
    ...valuesOf(variables),
    CLOUDFLARE_API_TOKEN: apiToken,
    CLOUDFLARE_ACCOUNT_ID: accountId,
    [STAGE_ENV]: undefined,
  });
});

/**
 * Whether an `alchemy plan` replaces the Website Worker. A replaced Worker gets a new tag, and
 * Cloudflare deletes the build configuration with the old one. Alchemy prints a resource's line as
 * `[<FQN>] <action>`, after its log prefix `[<time>] <LEVEL>: `.
 *
 * @see `formatPlan` in Alchemy's `src/Cli/LoggingCli.ts` and `prettyLine` in `src/Util/ConsoleSink.ts`
 */
export const replacesWebsite = (plan: string) =>
  /^(?:\[[\d:.]+\] [A-Z]+: )?\[Website\] replace\b/mu.test(
    stripVTControlCharacters(plan),
  );

/** Without `--detailed`, `alchemy plan` names resources only, never values. */
const plan = Effect.fn("DeployedStage.plan")(function* (
  stage: Deployed,
  variables: readonly StageVariable[],
) {
  const failed = () => new StageError({ message: "cannot run alchemy plan" });
  const { stdout, stderr, exitCode } = yield* capture(
    ChildProcess.make("alchemy", ["plan", "--stage", stage], {
      cwd: app().root,
      stdin: "ignore",
      env: { ...alchemyEnv(valuesOf(variables), "check"), NO_COLOR: "1" },
      extendEnv: true,
    }),
  ).pipe(Effect.mapError(failed));
  return {
    ok: exitCode === ChildProcessSpawner.ExitCode(0),
    output: `${stdout}${stderr}`,
  };
});

export const check = Effect.fn("DeployedStage.check")(function* (
  stage: Deployed,
) {
  const variables = yield* readStageFile(stage);
  const problems: string[] = [];
  const planned = yield* plan(stage, variables);
  if (planned.ok) {
    yield* Console.log(`${stage}: plan succeeds`);
    if (replacesWebsite(planned.output))
      yield* Console.error(
        `stage: warning: the plan replaces the Website Worker, which deletes its build configuration; run vp run stage up ${stage} after the deploy`,
      );
  } else {
    yield* Console.error(
      planned.output.trimEnd().split("\n").slice(-20).join("\n"),
    );
    problems.push("the plan fails");
  }
  const token = yield* readBuildToken();
  if (token.step._tag !== "Keep")
    problems.push(tokenProblem(token.name)(token.step));
  const tag = yield* findTag(websiteOf(stage));
  if (Option.isNone(tag)) problems.push(`${websiteOf(stage)} does not exist`);
  else {
    const { config, steps } = yield* readPlan(
      stage,
      tag,
      buildTokenOf(token.step),
    );
    problems.push(
      ...steps.map((step) => `it needs to ${describeStep(stage)(step)}`),
    );
    if (Option.isSome(config)) {
      problems.push(
        ...variableProblems(
          variables,
          config.value.production_settings.environment_variables,
        ),
      );
      const [latest] = yield* listBuilds(tag.value, 1);
      if (latest === undefined) problems.push("no build has run");
      else if (latest.status !== "stopped")
        yield* Console.log(
          `${stage}: build ${latest.build_uuid} of ${latest.build_trigger_metadata.commit_hash} is running; wait for it with vp run stage wait ${stage}`,
        );
      else if (latest.build_outcome === "success")
        yield* Console.log(`${stage}: build ${latest.build_uuid} succeeded`);
      else
        problems.push(
          `the latest build ${latest.build_uuid} ended ${latest.build_outcome ?? "without an outcome"}`,
        );
    }
  }
  if (problems.length > 0)
    return yield* new StageError({
      message: `${stage}: ${problems.join("; ")}. Run vp run stage up ${stage}`,
    });
  yield* Console.log(
    `${stage}: the build configuration is canonical and holds every field of .env.${stage}`,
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

const readStateRows = (stage: Deployed) =>
  alchemyState(["ls", `${app().name}/${stage}`, "-r"]).pipe(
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

const readInventory = Effect.fn("DeployedStage.readInventory")(function* (
  stage: Deployed,
) {
  const rows = yield* readStateRows(stage);
  const output = `${app().name}/${stage}/output`;
  const resources = yield* Effect.forEach(
    rows.filter((row) => row !== output),
    readResource,
  );
  const tag = yield* findTag(websiteOf(stage));
  const website = Option.isSome(tag)
    ? Option.some<Website>({
        name: websiteOf(stage),
        tag: tag.value,
        buildConfiguration: Option.isSome(yield* readBuildConfig(tag.value)),
        latestBuild: Array.head(yield* listBuilds(tag.value, 1)),
      })
    : Option.none<Website>();
  const inventory: Inventory = {
    stage,
    rows,
    resources,
    durableObjectNamespaces: [],
    website,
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
) {
  const databases = inventory.resources.flatMap((resource) =>
    resource._tag === "Database" ? [resource.id] : [],
  );
  return {
    rows: yield* readStateRows(inventory.stage),
    workers: yield* Effect.filter(workerNamesOf(inventory), (name) =>
      Effect.map(findTag(name), Option.isSome),
    ),
    databases: yield* Effect.filter(databases, databaseExists),
    durableObjectNamespaces: yield* listDurableObjectNamespaces,
    buildConfiguration: Option.isSome(inventory.website)
      ? Option.isSome(yield* readBuildConfig(inventory.website.value.tag))
      : false,
    customDomains: yield* listCustomDomains,
  } satisfies Observed;
});

/**
 * Tears the stage down from what Alchemy's state and Cloudflare hold now, so a rerun after any
 * failure converges: the Website's Builds configuration first, so no build deploys into the
 * destroy, then every resource in the state, then an audit that nothing is left. Never runs the
 * stack's program, so it needs no checkout of the stage's branch and no `.env.<stage>`.
 */
export const destroy = Effect.fn("DeployedStage.destroy")(function* (
  stage: Deployed,
  options: {
    readonly dryRun: boolean;
    readonly run: Extract<StageRun, "destroy" | "reset">;
  },
) {
  const inventory = yield* readInventory(stage);
  yield* Console.log(describeInventory(inventory));
  const running = runningBuild(inventory);
  if (Option.isSome(running))
    return yield* new StageError({
      message: `build ${running.value.build_uuid} of ${websiteOf(stage)} is ${running.value.status}; wait for it to stop (cf builds logs get ${running.value.build_uuid}), then rerun`,
    });
  if (options.dryRun) {
    yield* Console.log(
      `${stage}: destroy would\n${destroySteps(inventory)
        .map((step) => `  - ${step}`)
        .join("\n")}`,
    );
    return;
  }
  if (
    Option.isSome(inventory.website) &&
    inventory.website.value.buildConfiguration
  ) {
    yield* deleteBuildConfig(inventory.website.value.tag);
    yield* Console.error(
      `stage: deleted the Builds configuration on tag ${inventory.website.value.tag}`,
    );
  }
  if (inventory.rows.length > 0)
    yield* alchemy(["destroy", "--stage", stage, "--yes"], options.run);
  const left = leftovers(inventory, yield* observe(inventory));
  if (left.length > 0)
    return yield* new StageError({
      message: `${stage}: the destroy left ${left.map(describeLeftover).join("; ")}; rerun to retry`,
    });
  yield* Console.log(`${stage}: nothing left`);
});

const reset = Effect.fn("DeployedStage.reset")(function* (
  stage: ResettableDeployed,
) {
  yield* readStageFile(stage);
  yield* requireBranchCheckout(stage);
  yield* destroy(stage, { dryRun: false, run: "reset" });
  yield* up(stage, { dryRun: false, confirmed: false });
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
  ({ stage }) =>
    check(stage).pipe(
      Effect.provide(FetchHttpClient.layer),
      Effect.mapError(toUserError),
    ),
).pipe(
  Command.withDescription(
    "Read only: whether the plan succeeds and replaces the Website, the app's build token exists with rigging's permissions, the build configuration is canonical, its variables match .env.<stage> by name, and the latest build succeeded or is still running.",
  ),
);

const waitCommand = Command.make(
  "wait",
  { stage: stageArgument },
  ({ stage }) => wait(stage).pipe(Effect.mapError(toUserError)),
).pipe(
  Command.withDescription(
    "Read only: wait for the build of the stage's branch head on origin to finish, print its uuid if it succeeded, and fail otherwise.",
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
    "Destroy staging, deleting its D1 and Durable Object data, then run up staging.",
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
    "Destroy a deployed stage, production included, with its D1 and Durable Object data: delete the Website's build configuration, run alchemy destroy, then fail naming anything left. Rerun to converge.",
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
