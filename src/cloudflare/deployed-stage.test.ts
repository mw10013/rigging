import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { it as effectIt } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Console from "effect/Console";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";

import { app } from "#rigging/core/app.ts";

import {
  type BuildConfig,
  buildDrift,
  buildPlan,
  buildTokenPlan,
  canonicalBuild,
  destroy,
  ensureWebsite,
  readBuildConfig,
  replacesWebsite,
  SHARED_BUILD_TOKEN,
  stageVariables,
  staleVariables,
  up,
  variableProblems,
  wait,
} from "./deployed-stage.ts";

const TOKEN = "9faa0f15-edb6-4265-aa27-2f944dd4c14e";

const configFor = (
  canonical: ReturnType<typeof canonicalBuild>,
  overrides: {
    readonly repo_name?: string;
    readonly branch?: string;
    readonly previews_enabled?: boolean;
    readonly production_settings?: Partial<BuildConfig["production_settings"]>;
  } = {},
): BuildConfig => ({
  git_repository: {
    repo_name: overrides.repo_name ?? "baton",
    branch: overrides.branch ?? canonical.branch,
  },
  production_settings: {
    ...canonical.production_settings,
    environment_variables: {},
    ...overrides.production_settings,
  },
  previews_enabled: overrides.previews_enabled ?? canonical.previews_enabled,
});

describe("canonicalBuild", () => {
  it("builds the stage's branch with previews off and deploys through the stage's script", () => {
    expect(canonicalBuild("staging", TOKEN, [])).toStrictEqual({
      branch: "main",
      previews_enabled: false,
      production_settings: {
        build_token_uuid: TOKEN,
        build_command: "",
        deploy_command: "pnpm exec vp run deploy:staging",
        root_directory: "/",
        path_includes: ["*"],
        path_excludes: [],
        build_caching_enabled: false,
      },
    });
    expect(canonicalBuild("production", TOKEN, []).branch).toBe("production");
  });

  it("excludes the app's build watch paths", () => {
    expect(
      canonicalBuild("staging", TOKEN, ["main.journal", "years/*"])
        .production_settings.path_excludes,
    ).toStrictEqual(["main.journal", "years/*"]);
  });
});

describe("buildDrift", () => {
  const canonical = canonicalBuild("production", TOKEN, []);

  it("is empty for a canonical configuration, whatever its variables", () => {
    expect(
      buildDrift(
        configFor(canonical, {
          production_settings: {
            environment_variables: { API_KEY: { is_secret: false } },
          },
        }),
        canonical,
      ),
    ).toStrictEqual([]);
  });

  it("names each differing setting, the branch and previews", () => {
    expect(
      buildDrift(
        configFor(canonical, {
          branch: "main",
          previews_enabled: true,
          production_settings: {
            build_token_uuid: "other-token",
            deploy_command:
              "pnpm exec vp exec alchemy deploy --stage production --yes",
            path_includes: ["src/*"],
          },
        }),
        canonical,
      ),
    ).toStrictEqual([
      "build_token_uuid",
      "deploy_command",
      "path_includes",
      "branch",
      "previews_enabled",
    ]);
  });

  it("names path_excludes when the configuration's excludes differ from the app's", () => {
    const excluding = canonicalBuild("production", TOKEN, ["years/*"]);
    expect(buildDrift(configFor(canonical), excluding)).toStrictEqual([
      "path_excludes",
    ]);
    expect(buildDrift(configFor(excluding), canonical)).toStrictEqual([
      "path_excludes",
    ]);
    expect(buildDrift(configFor(excluding), excluding)).toStrictEqual([]);
  });
});

describe("buildPlan", () => {
  const canonical = canonicalBuild("production", TOKEN, []);

  it("creates the configuration when the Website has none", () => {
    expect(buildPlan(canonical, "baton", Option.none())).toStrictEqual([
      { _tag: "Create" },
    ]);
  });

  it("replaces a configuration on another repository", () => {
    expect(
      buildPlan(
        canonical,
        "baton",
        Option.some(configFor(canonical, { repo_name: "other" })),
      ),
    ).toStrictEqual([
      { _tag: "Delete", repoName: "other" },
      { _tag: "Create" },
    ]);
  });

  it("updates a drifted configuration in place, previews included", () => {
    expect(
      buildPlan(
        canonical,
        "baton",
        Option.some(
          configFor(canonical, {
            previews_enabled: true,
            production_settings: { build_caching_enabled: true },
          }),
        ),
      ),
    ).toStrictEqual([
      {
        _tag: "Update",
        settings: ["build_caching_enabled", "previews_enabled"],
      },
    ]);
  });

  it("is empty for a canonical configuration", () => {
    expect(
      buildPlan(canonical, "baton", Option.some(configFor(canonical))),
    ).toStrictEqual([]);
  });
});

describe("buildTokenPlan", () => {
  const policy = (resource: string, ...groups: readonly string[]) => ({
    effect: "allow",
    resources: { [resource]: "*" },
    permission_groups: groups.map((id) => ({ id })),
  });
  const wanted = [
    policy("com.cloudflare.api.account.a1", "d1-write", "scripts-write"),
    policy("com.cloudflare.api.account.zone.*", "routes-write"),
  ];
  const record = Option.some({ uuid: "uuid-1", tokenId: "token-1" });

  it("keeps a registered token whose permissions match, in any order", () => {
    expect(
      buildTokenPlan(
        {
          record,
          apiTokens: [
            {
              id: "token-1",
              policies: [
                policy("com.cloudflare.api.account.zone.*", "routes-write"),
                policy("com.cloudflare.api.account.a1", "scripts-write"),
                policy("com.cloudflare.api.account.a1", "d1-write"),
              ],
            },
          ],
        },
        wanted,
      ),
    ).toStrictEqual({ _tag: "Keep", uuid: "uuid-1" });
  });

  it("updates a registered token whose permissions differ, on any resource", () => {
    for (const policies of [
      [policy("com.cloudflare.api.account.a1", "d1-write", "scripts-write")],
      [
        policy("com.cloudflare.api.account.a2", "d1-write", "scripts-write"),
        policy("com.cloudflare.api.account.zone.*", "routes-write"),
      ],
    ])
      expect(
        buildTokenPlan(
          { record, apiTokens: [{ id: "token-1", policies }] },
          wanted,
        ),
      ).toStrictEqual({ _tag: "Update", uuid: "uuid-1", tokenId: "token-1" });
  });

  it("creates the token when Builds has none, deleting every API token of its name", () => {
    expect(
      buildTokenPlan(
        {
          record: Option.none(),
          apiTokens: [
            { id: "token-1", policies: wanted },
            { id: "token-2", policies: [] },
          ],
        },
        wanted,
      ),
    ).toStrictEqual({
      _tag: "Create",
      deadRecord: Option.none(),
      strayTokens: ["token-1", "token-2"],
    });
  });

  it("replaces a record whose API token is gone", () => {
    expect(
      buildTokenPlan(
        { record, apiTokens: [{ id: "token-2", policies: wanted }] },
        wanted,
      ),
    ).toStrictEqual({
      _tag: "Create",
      deadRecord: Option.some("uuid-1"),
      strayTokens: ["token-2"],
    });
  });
});

const PLAN = `[20:38:14.751] INFO: Plan ready (20.7s)
[20:38:14.752] INFO: Plan: 2 to update, 1 tasks
[20:38:14.752] INFO: [Backend] update
[20:38:14.753] INFO: [Database] noop
[20:38:14.753] INFO: [Website] update
[20:38:14.753] INFO: [Website/BACKEND] noop
[20:38:14.753] INFO: [Seed] run [action]
`;

describe("replacesWebsite", () => {
  it("spots the Website's replacement after the log prefix", () => {
    expect(
      replacesWebsite(PLAN.replace("[Website] update", "[Website] replace")),
    ).toBe(true);
    expect(
      replacesWebsite(
        "\u001B[90m[20:38:14.753]\u001B[0m \u001B[32mINFO\u001B[0m: \u001B[36m[Website]\u001B[0m \u001B[33mreplace\u001B[0m",
      ),
    ).toBe(true);
  });

  it("ignores an update and the replacement of another resource or a binding", () => {
    expect(replacesWebsite(PLAN)).toBe(false);
    expect(
      replacesWebsite(
        `${PLAN.replace("[Backend] update", "[Backend] replace").replace(
          "[Website/BACKEND] noop",
          "[Website/BACKEND] replace",
        )}[20:38:14.753] INFO: [WebsiteAssets] replace\n`,
      ),
    ).toBe(false);
  });
});

const Fields = Schema.Struct({
  API_KEY: Schema.NonEmptyString,
  API_SECRET: Schema.Redacted(Schema.String.check(Schema.isPattern(/^sk_/u))),
  CONTROL_TOKEN: Schema.optional(
    Schema.Redacted(Schema.String.check(Schema.isPattern(/^ct_/u))),
  ),
});

const SECRET = "sk_s3cr3t-value";
const CONTROL_TOKEN = "ct_s3cr3t-token";

const variablesOf = (file: Record<string, string>) =>
  Effect.runSyncExit(stageVariables(Fields, file, ".env.staging"));

const failureOf = (exit: Exit.Exit<unknown, unknown>) =>
  Exit.isFailure(exit) ? String(Cause.squash(exit.cause)) : "";

const shownVariablesOf = (file: Record<string, string>) => {
  const exit = variablesOf(file);
  return Exit.isSuccess(exit)
    ? exit.value.map(({ name, value, secret }) => ({
        name,
        value: Redacted.value(value),
        secret,
      }))
    : failureOf(exit);
};

describe("stageVariables", () => {
  it("makes one variable per field the file sets, a Redacted field a secret, the value the file's raw string", () => {
    expect(
      shownVariablesOf({
        API_KEY: "key",
        API_SECRET: SECRET,
        CONTROL_TOKEN,
      }),
    ).toStrictEqual([
      { name: "API_KEY", value: "key", secret: false },
      { name: "API_SECRET", value: SECRET, secret: true },
      { name: "CONTROL_TOKEN", value: CONTROL_TOKEN, secret: true },
    ]);
  });

  it("makes no variable for an optional field the file leaves out or leaves empty", () => {
    const required = [
      { name: "API_KEY", value: "key", secret: false },
      { name: "API_SECRET", value: SECRET, secret: true },
    ];
    expect(
      shownVariablesOf({ API_KEY: "key", API_SECRET: SECRET }),
    ).toStrictEqual(required);
    expect(
      shownVariablesOf({
        API_KEY: "key",
        API_SECRET: SECRET,
        CONTROL_TOKEN: "",
      }),
    ).toStrictEqual(required);
  });

  it("names an optional field the file holds invalid, never its value", () => {
    const message = failureOf(
      variablesOf({
        API_KEY: "key",
        API_SECRET: SECRET,
        CONTROL_TOKEN: "bad-token",
      }),
    );
    expect(message).toContain("lacks or has invalid CONTROL_TOKEN");
    expect(message).not.toContain("bad-token");
  });

  it("names a missing, invalid or undeclared field, never a value", () => {
    const message = failureOf(
      variablesOf({ API_SECRET: "not-a-key", EXTRA: SECRET }),
    );
    expect(message).toContain("lacks or has invalid API_KEY, API_SECRET");
    expect(message).toContain(
      "holds EXTRA, which stacks/stage-env.ts does not declare",
    );
    expect(message).not.toContain(SECRET);
    expect(message).not.toContain("not-a-key");
  });

  it("refuses an empty value for a non-empty field", () => {
    expect(
      failureOf(variablesOf({ API_KEY: "", API_SECRET: SECRET })),
    ).toContain("lacks or has invalid API_KEY");
  });
});

describe("build configuration variables", () => {
  const variablesFor = (file: Record<string, string>) => {
    const exit = variablesOf(file);
    return Exit.isSuccess(exit) ? exit.value : [];
  };
  const variables = variablesFor({ API_KEY: "key", API_SECRET: SECRET });

  it("finds the configuration's variables the file does not set", () => {
    expect(
      staleVariables(variables, {
        API_KEY: { is_secret: false },
        OLD: { is_secret: true },
      }),
    ).toStrictEqual(["OLD"]);
  });

  it("reports a missing name, a wrong secrecy and an undeclared name, and nothing when they match", () => {
    expect(
      variableProblems(variables, {
        API_KEY: { is_secret: true },
        OLD: { is_secret: false },
      }),
    ).toStrictEqual([
      "the build configuration holds API_KEY as a secret",
      "the build configuration lacks API_SECRET",
      "the build configuration holds OLD, which the file does not set",
    ]);
    expect(
      variableProblems(variables, {
        API_KEY: { is_secret: false },
        API_SECRET: { is_secret: true },
      }),
    ).toStrictEqual([]);
  });

  it("deletes an optional field the file leaves out from the configuration, and sets it where the file holds it", () => {
    const existing = {
      API_KEY: { is_secret: false },
      API_SECRET: { is_secret: true },
      CONTROL_TOKEN: { is_secret: true },
    };
    expect(variables.map(({ name }) => name)).toStrictEqual([
      "API_KEY",
      "API_SECRET",
    ]);
    expect(staleVariables(variables, existing)).toStrictEqual([
      "CONTROL_TOKEN",
    ]);
    expect(variableProblems(variables, existing)).toStrictEqual([
      "the build configuration holds CONTROL_TOKEN, which the file does not set",
    ]);
    const staging = variablesFor({
      API_KEY: "key",
      API_SECRET: SECRET,
      CONTROL_TOKEN,
    });
    expect(staleVariables(staging, existing)).toStrictEqual([]);
    expect(variableProblems(staging, existing)).toStrictEqual([]);
  });
});

const FAKES = {
  cf: `#!/bin/sh
case "$*" in
  "workers scripts search --name "*) cat "$DEVKIT_FAKES/scripts.json" ;;
  "builds workers get "*)
    if [ -f "$DEVKIT_FAKES/config.json" ]; then cat "$DEVKIT_FAKES/config.json"
    else cat "$DEVKIT_FAKES/config.err" >&2; exit 1; fi ;;
  "builds workers edit "*) printf '%s' "$6" > "$DEVKIT_FAKES/settings.json" ;;
  "builds tokens list") cat "$DEVKIT_FAKES/tokens.json" ;;
  "builds create "*)
    echo "$*" > "$DEVKIT_FAKES/build.args"
    echo '{"build_uuid":"b1","status":"queued","build_outcome":null}' ;;
  "builds get b1") echo '{"build_uuid":"b1","status":"stopped","build_outcome":"success"}' ;;
  "builds list --worker "*)
    n=$(cat "$DEVKIT_FAKES/lists" 2>/dev/null || echo 0)
    echo $((n + 1)) > "$DEVKIT_FAKES/lists"
    echo 'result_info: {"page":1}' >&2
    if [ -f "$DEVKIT_FAKES/builds.$n.json" ]; then cat "$DEVKIT_FAKES/builds.$n.json"
    else cat "$DEVKIT_FAKES/builds.json"; fi ;;
  "durable-objects namespaces list") cat "$DEVKIT_FAKES/namespaces.json" ;;
  "d1 get "*)
    if [ -f "$DEVKIT_FAKES/d1.$3" ]; then echo '{}'
    else echo "[7404] The database $3 could not be found" >&2; exit 1; fi ;;
  *) echo "unexpected cf $*" >&2; exit 1 ;;
esac
`,
  git: `#!/bin/sh
shift 2
echo "$*" >> "$DEVKIT_FAKES/git.log"
case "$*" in
  "status --porcelain") cat "$DEVKIT_FAKES/status" ;;
  "fetch origin "*) ;;
  "rev-parse HEAD") cat "$DEVKIT_FAKES/head" ;;
  "rev-parse origin/"*) cat "$DEVKIT_FAKES/origin" ;;
  "remote get-url origin") echo "git@github.com:owner/baton.git" ;;
  "ls-remote origin main") printf 'c2\trefs/heads/main\n' ;;
  *) echo "unexpected git $*" >&2; exit 1 ;;
esac
`,
  alchemy: `#!/bin/sh
case "$1 $2" in
  "state ls")
    if [ -s "$DEVKIT_FAKES/rows" ]; then cat "$DEVKIT_FAKES/rows"
    else echo "error: $3: path does not exist" >&2; exit 1; fi
    exit 0 ;;
  "state cat") cat "$DEVKIT_FAKES/row.\${3##*/}"; exit 0 ;;
esac
echo "$*" > "$DEVKIT_FAKES/alchemy.args"
echo "$DEVKIT_STAGE_RUN $API_KEY $API_SECRET" > "$DEVKIT_FAKES/alchemy.env"
if [ "$1" = destroy ]; then
  rm -f "$DEVKIT_FAKES/rows" "$DEVKIT_FAKES"/d1.*
  echo '[]' > "$DEVKIT_FAKES/scripts.json"
  echo '[]' > "$DEVKIT_FAKES/namespaces.json"
  [ -f "$DEVKIT_FAKES/keep-d1" ] && cp "$DEVKIT_FAKES/keep-d1" "$DEVKIT_FAKES/d1.db-1"
  exit 0
fi
cp "$DEVKIT_FAKES/deployed.json" "$DEVKIT_FAKES/scripts.json"
`,
};

const useFakes = () => {
  const saved = { path: process.env.PATH, fakes: process.env.DEVKIT_FAKES };
  let fakes = "";
  const fake = (file: string) => path.join(fakes, file);

  beforeEach(() => {
    fakes = fs.mkdtempSync(path.join(os.tmpdir(), "rigging-stage-"));
    for (const [name, script] of Object.entries(FAKES))
      fs.writeFileSync(fake(name), script, { mode: 0o755 });
    fs.writeFileSync(fake("scripts.json"), "[]");
    fs.writeFileSync(fake("namespaces.json"), "[]");
    fs.writeFileSync(fake("deployed.json"), website("staging", "tag-new"));
    process.env.PATH = `${fakes}:/usr/bin:/bin`;
    process.env.DEVKIT_FAKES = fakes;
  });

  afterEach(() => {
    process.env.PATH = saved.path;
    process.env.DEVKIT_FAKES = saved.fakes;
    fs.rmSync(fakes, { recursive: true, force: true });
  });

  return {
    dir: () => fakes,
    fake,
    read: (file: string) =>
      fs.existsSync(fake(file)) ? fs.readFileSync(fake(file), "utf8") : "",
  };
};

const website = (stage: "staging" | "production", id: string) =>
  JSON.stringify([{ id, script_name: `${app().name}-website-${stage}` }]);

describe("readBuildConfig", () => {
  const { fake } = useFakes();
  const run = () =>
    Effect.runPromiseExit(
      readBuildConfig("tag-old").pipe(Effect.provide(NodeServices.layer)),
    );
  const canonical = canonicalBuild("staging", TOKEN, []);

  it("reads the Worker's configuration", async () => {
    const config = configFor(canonical, {
      production_settings: {
        environment_variables: { API_KEY: { is_secret: false } },
      },
    });
    fs.writeFileSync(fake("config.json"), JSON.stringify(config));
    const result = await run();
    expect(Exit.isSuccess(result) && result.value).toStrictEqual(
      Option.some(config),
    );
  });

  it("reads none when Builds has no configuration for the Worker, so the plan creates one", async () => {
    fs.writeFileSync(
      fake("config.err"),
      "[12040] No build configuration associated with that script tag was found\n404 Not Found\n",
    );
    const result = await run();
    expect(Exit.isSuccess(result) && result.value).toStrictEqual(Option.none());
    expect(
      Exit.isSuccess(result) && buildPlan(canonical, "baton", result.value),
    ).toStrictEqual([{ _tag: "Create" }]);
  });

  it("fails on any other cf failure", async () => {
    fs.writeFileSync(fake("config.err"), "[10000] Authentication error\n");
    expect(failureOf(await run())).toContain("Authentication error");
  });
});

describe("ensureWebsite", () => {
  const { dir, fake, read } = useFakes();
  const checkout = (state: {
    status?: string;
    head?: string;
    origin?: string;
  }) => {
    fs.writeFileSync(fake("status"), state.status ?? "");
    fs.writeFileSync(fake("head"), state.head ?? "abc123\n");
    fs.writeFileSync(fake("origin"), state.origin ?? "abc123\n");
  };
  const exit = variablesOf({ API_KEY: "key", API_SECRET: SECRET });
  const variables = Exit.isSuccess(exit) ? exit.value : [];
  const run = (stage: "staging" | "production") =>
    Effect.runPromiseExit(
      ensureWebsite(stage, variables).pipe(Effect.provide(NodeServices.layer)),
    );

  it("reaches only the fake alchemy", () => {
    expect(
      (process.env.PATH ?? "")
        .split(":")
        .filter((directory) => fs.existsSync(path.join(directory, "alchemy"))),
    ).toStrictEqual([dir()]);
  });

  it("deploys a missing Website from a clean checkout at origin, values in the environment only", async () => {
    checkout({});
    const result = await run("staging");
    expect(Exit.isSuccess(result) && result.value).toBe("tag-new");
    expect(read("git.log")).toContain("fetch origin main");
    expect(read("alchemy.args")).toBe("deploy --stage staging --yes\n");
    expect(read("alchemy.env")).toBe(`up key ${SECRET}\n`);
  });

  it("checks production's checkout against origin/production", async () => {
    checkout({});
    fs.writeFileSync(fake("deployed.json"), website("production", "tag-prod"));
    const result = await run("production");
    expect(Exit.isSuccess(result) && result.value).toBe("tag-prod");
    expect(read("git.log")).toContain("rev-parse origin/production");
    expect(read("alchemy.args")).toBe("deploy --stage production --yes\n");
  });

  it("refuses a dirty checkout before deploying", async () => {
    checkout({ status: " M src/app.ts\n" });
    expect(failureOf(await run("staging"))).toContain(
      "has uncommitted changes; commit or stash them",
    );
    expect(read("alchemy.args")).toBe("");
  });

  it("refuses a checkout that is not origin's branch", async () => {
    checkout({ head: "abc123\n", origin: "def456\n" });
    expect(failureOf(await run("staging"))).toContain(
      "HEAD abc123 is not origin/main def456; check out main at origin/main (git switch main, then git pull --ff-only if behind or git push if ahead)",
    );
    expect(read("alchemy.args")).toBe("");
  });

  it("deploys nothing and reads no checkout when the Website exists", async () => {
    fs.writeFileSync(fake("scripts.json"), website("staging", "tag-old"));
    const result = await run("staging");
    expect(Exit.isSuccess(result) && result.value).toBe("tag-old");
    expect(read("git.log")).toBe("");
    expect(read("alchemy.args")).toBe("");
  });
});

describe("up", () => {
  const { fake, read } = useFakes();
  const { name, root: workspace } = app();
  const schemaModule = pathToFileURL(
    path.join(workspace, "node_modules/effect/dist/Schema.js"),
  ).href;
  let root = "";
  let requests: {
    readonly method: string;
    readonly url: string;
    readonly authorization: string | null;
    readonly body: unknown;
  }[] = [];
  let answer = () => Response.json({ success: true, errors: [] });
  let env: Record<string, string> = {};
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    requests.push({
      method: request.method,
      url: request.url,
      authorization: request.headers.get("authorization"),
      body: await request.json(),
    });
    return answer();
  };
  const stageEnv = (source: string) => {
    fs.writeFileSync(path.join(root, "stacks/stage-env.ts"), source);
  };
  const run = () =>
    Effect.runPromiseExit(
      up("staging", { dryRun: false, confirmed: false }).pipe(
        Effect.provide(FetchHttpClient.layer),
        Effect.provideService(FetchHttpClient.Fetch, fetch),
        Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnvRecord(env))),
        Effect.provide(NodeServices.layer),
      ),
    );
  const FIELDS = `import * as Schema from ${JSON.stringify(schemaModule)};
export default Schema.Struct({
  API_KEY: Schema.NonEmptyString,
  API_SECRET: Schema.Redacted(Schema.String),
  CONTROL_TOKEN: Schema.optional(Schema.Redacted(Schema.String)),
});
`;

  beforeEach(() => {
    requests = [];
    answer = () => Response.json({ success: true, errors: [] });
    env = {
      CLOUDFLARE_API_TOKEN: "api-token",
      CLOUDFLARE_ACCOUNT_ID: "account-1",
    };
    root = fs.mkdtempSync(path.join(os.tmpdir(), "rigging-app-"));
    fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name }));
    fs.mkdirSync(path.join(root, "stacks"));
    fs.writeFileSync(
      path.join(root, ".env.staging"),
      `API_KEY=key\nAPI_SECRET=${SECRET}\nCONTROL_TOKEN=\n`,
    );
    vi.spyOn(process, "cwd").mockReturnValue(root);
    fs.writeFileSync(fake("scripts.json"), website("staging", "tag-old"));
    fs.writeFileSync(
      fake("tokens.json"),
      JSON.stringify([
        { build_token_uuid: TOKEN, build_token_name: SHARED_BUILD_TOKEN },
      ]),
    );
    fs.writeFileSync(
      fake("config.json"),
      JSON.stringify(
        configFor(canonicalBuild("staging", TOKEN, []), {
          production_settings: {
            environment_variables: {
              API_KEY: { is_secret: false },
              OLD: { is_secret: true },
            },
          },
        }),
      ),
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("sets the file's variables on the build configuration through the API, deletes the ones it lacks, and builds", async () => {
    stageEnv(FIELDS);
    const result = await run();
    expect(failureOf(result)).toBe("");
    expect(requests).toStrictEqual([
      {
        method: "PATCH",
        url: "https://api.cloudflare.com/client/v4/accounts/account-1/builds/workers/tag-old",
        authorization: "Bearer api-token",
        body: {
          production_settings: {
            environment_variables: {
              API_KEY: { value: "key", is_secret: false },
              API_SECRET: { value: SECRET, is_secret: true },
              OLD: null,
            },
          },
        },
      },
    ]);
    expect(read("build.args")).toBe("builds create tag-old --branch main\n");
  });

  it("names Cloudflare's error, never a value, and builds nothing when the API refuses the variables", async () => {
    stageEnv(FIELDS);
    answer = () =>
      Response.json(
        {
          success: false,
          errors: [{ code: 10_000, message: "Authentication error" }],
        },
        { status: 403 },
      );
    const message = failureOf(await run());
    expect(message).toContain(
      "the Cloudflare API answered 403 [10000] Authentication error",
    );
    expect(message).not.toContain(SECRET);
    expect(message).not.toContain("api-token");
    expect(read("build.args")).toBe("");
  });

  it("names a missing CLOUDFLARE_ACCOUNT_ID before any request", async () => {
    stageEnv(FIELDS);
    env = { CLOUDFLARE_API_TOKEN: "api-token" };
    expect(failureOf(await run())).toContain(
      "CLOUDFLARE_ACCOUNT_ID is not set",
    );
    expect(requests).toStrictEqual([]);
  });

  it("writes the build watch path excludes package.json declares", async () => {
    fs.writeFileSync(
      path.join(root, "package.json"),
      JSON.stringify({
        name,
        rigging: { buildPathExcludes: ["main.journal", "years/*"] },
      }),
    );
    stageEnv(FIELDS);
    // The fake keeps serving the old configuration, so up reports it still drifts after the update.
    expect(failureOf(await run())).toContain("update path_excludes");
    expect(JSON.parse(read("settings.json"))).toMatchObject({
      production_settings: { path_excludes: ["main.journal", "years/*"] },
    });
  });

  it("refuses a stage-env module without a default export", async () => {
    stageEnv("export const fields = {};\n");
    expect(failureOf(await run())).toContain(
      "must export a Schema.Struct of the stage's fields as its default",
    );
    expect(requests).toStrictEqual([]);
  });

  it("refuses a stage-env module whose default is a schema but no Struct", async () => {
    stageEnv(
      `import * as Schema from ${JSON.stringify(schemaModule)};\nexport default Schema.String;\n`,
    );
    expect(failureOf(await run())).toContain(
      "must export a Schema.Struct of the stage's fields as its default",
    );
  });
});

describe("wait", () => {
  const { fake, read } = useFakes();
  const builds = (
    file: string,
    ...list: readonly {
      readonly uuid: string;
      readonly commit: string;
      readonly status: string;
      readonly outcome: string | null;
    }[]
  ) => {
    fs.writeFileSync(
      fake(file),
      JSON.stringify(
        list.map(({ uuid, commit, status, outcome }) => ({
          build_uuid: uuid,
          status,
          build_outcome: outcome,
          build_trigger_metadata: { commit_hash: commit },
        })),
      ),
    );
  };
  const older = {
    uuid: "b-old",
    commit: "c1",
    status: "stopped",
    outcome: "success",
  };

  /** Advances the test clock in steps of real time, so each poll's child process can run. */
  const run = Effect.gen(function* () {
    const printed: string[] = [];
    const errors: string[] = [];
    const fiber = yield* Effect.forkChild(
      wait("staging").pipe(
        Effect.provide(NodeServices.layer),
        Effect.provideService(Console.Console, {
          ...globalThis.console,
          log: (...args: readonly unknown[]) => {
            printed.push(args.join(" "));
          },
          error: (...args: readonly unknown[]) => {
            errors.push(args.join(" "));
          },
        }),
        Effect.exit,
      ),
    );
    while (fiber.pollUnsafe() === undefined) {
      yield* Effect.promise(() => sleep(10));
      yield* TestClock.adjust(Duration.minutes(1));
    }
    return { exit: yield* Fiber.join(fiber), printed, errors };
  });

  beforeEach(() => {
    fs.writeFileSync(fake("scripts.json"), website("staging", "tag-old"));
  });

  effectIt.effect(
    "prints the uuid of the succeeded build of origin's main",
    () =>
      Effect.gen(function* () {
        builds(
          "builds.json",
          { uuid: "b2", commit: "c2", status: "stopped", outcome: "success" },
          older,
        );
        const { exit, printed, errors } = yield* run;
        expect(failureOf(exit)).toBe("");
        expect(printed).toStrictEqual(["b2"]);
        expect(errors).toStrictEqual([
          "stage: waiting for the build of main c2",
        ]);
      }),
  );

  effectIt.effect(
    "names the outcome and the logs command of a failed build",
    () =>
      Effect.gen(function* () {
        builds(
          "builds.json",
          { uuid: "b2", commit: "c2", status: "stopped", outcome: "failure" },
          older,
        );
        const { exit, printed } = yield* run;
        expect(failureOf(exit)).toContain(
          "build b2 ended failure; read cf builds logs get b2",
        );
        expect(printed).toStrictEqual([]);
      }),
  );

  effectIt.effect("waits for a running build to stop", () =>
    Effect.gen(function* () {
      builds(
        "builds.0.json",
        { uuid: "b2", commit: "c2", status: "running", outcome: null },
        older,
      );
      builds(
        "builds.json",
        { uuid: "b2", commit: "c2", status: "stopped", outcome: "success" },
        older,
      );
      const { exit, printed } = yield* run;
      expect(failureOf(exit)).toBe("");
      expect(printed).toStrictEqual(["b2"]);
      expect(Number(read("lists"))).toBeGreaterThan(1);
    }),
  );

  effectIt.effect("says no build of the commit started when none appears", () =>
    Effect.gen(function* () {
      builds("builds.json", older);
      const { exit } = yield* run;
      expect(failureOf(exit)).toContain(
        "no build of main c2 started within 30m; a push whose paths match no build filter starts none",
      );
    }),
  );
});

describe("destroy", () => {
  const { fake, read } = useFakes();
  const { name } = app();
  const stateOf = `${name}/production`;
  let requests: { readonly method: string; readonly url: string }[] = [];
  const fetch: typeof globalThis.fetch = (input, init) => {
    const request = new Request(input, init);
    requests.push({ method: request.method, url: request.url });
    if (request.method === "DELETE") fs.rmSync(fake("config.json"));
    return Promise.resolve(
      Response.json({
        result:
          request.method === "GET" && fs.existsSync(fake("d1.db-1"))
            ? [
                {
                  hostname: "app.example.com",
                  service: `${name}-website-production`,
                },
              ]
            : [],
      }),
    );
  };
  const run = (dryRun = false) =>
    Effect.gen(function* () {
      const printed: string[] = [];
      const errors: string[] = [];
      const exit = yield* destroy("production", {
        dryRun,
        run: "destroy",
      }).pipe(
        Effect.provide(FetchHttpClient.layer),
        Effect.provideService(FetchHttpClient.Fetch, fetch),
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromEnvRecord({
              CLOUDFLARE_API_TOKEN: "api-token",
              CLOUDFLARE_ACCOUNT_ID: "account-1",
            }),
          ),
        ),
        Effect.provide(NodeServices.layer),
        Effect.provideService(Console.Console, {
          ...console,
          log: (line: string) => printed.push(line),
          error: (line: string) => errors.push(line),
        }),
        Effect.exit,
      );
      return { exit, printed: printed.join("\n"), errors };
    });
  const latest = (status: string) => {
    fs.writeFileSync(
      fake("builds.json"),
      JSON.stringify([
        {
          build_uuid: "b1",
          status,
          build_outcome: status === "stopped" ? "success" : null,
          build_trigger_metadata: { commit_hash: "c1" },
        },
      ]),
    );
  };

  beforeEach(() => {
    requests = [];
    const row = (file: string, value: unknown) => {
      fs.writeFileSync(fake(`row.${file}`), JSON.stringify(value));
    };
    fs.writeFileSync(
      fake("rows"),
      ["Website", "Database", "Secret", "output"]
        .map((file) => `${stateOf}/${file}`)
        .join("\n"),
    );
    row("Website", {
      fqn: "Website",
      resourceType: "Cloudflare.Worker",
      attr: {
        workerName: `${name}-website-production`,
        domain: { name: "app.example.com", aliases: [], redirects: [] },
      },
    });
    row("Database", {
      fqn: "Database",
      resourceType: "Cloudflare.D1Database",
      attr: { databaseId: "db-1", databaseName: "app-Database-production" },
    });
    row("Secret", {
      fqn: "Secret",
      resourceType: "Alchemy.Random",
      attr: { text: SECRET },
    });
    fs.writeFileSync(fake("d1.db-1"), "");
    fs.writeFileSync(fake("scripts.json"), website("production", "tag-old"));
    fs.writeFileSync(
      fake("namespaces.json"),
      JSON.stringify([
        {
          name: `${name}-website-production_Actor`,
          script: `${name}-website-production`,
        },
        { name: "other_Actor", script: "other" },
      ]),
    );
    fs.writeFileSync(
      fake("config.json"),
      JSON.stringify(configFor(canonicalBuild("production", TOKEN, []))),
    );
    fs.writeFileSync(
      fake("config.err"),
      "[12040] No build configuration associated with that script tag was found\n",
    );
    latest("stopped");
  });

  effectIt.effect(
    "prints the inventory and its steps by name, and changes nothing, on a dry run",
    () =>
      Effect.gen(function* () {
        const { exit, printed } = yield* run(true);
        expect(failureOf(exit)).toBe("");
        for (const shown of [
          `${stateOf}/output`,
          `Worker ${name}-website-production, on app.example.com`,
          "D1 app-Database-production",
          `Durable Object namespace ${name}-website-production_Actor`,
          "Secret: Alchemy.Random, state only",
          "delete the Builds configuration",
          "alchemy destroy --stage production",
        ])
          expect(printed).toContain(shown);
        expect(printed).not.toContain("other_Actor");
        expect(printed).not.toContain(SECRET);
        expect(requests).toStrictEqual([]);
        expect(read("alchemy.args")).toBe("");
      }),
  );

  effectIt.effect(
    "deletes the build configuration, destroys through Alchemy with the destroy run, finds nothing left, and converges on a rerun",
    () =>
      Effect.gen(function* () {
        const first = yield* run();
        expect(failureOf(first.exit)).toBe("");
        expect(requests).toStrictEqual([
          {
            method: "DELETE",
            url: "https://api.cloudflare.com/client/v4/accounts/account-1/builds/workers/tag-old",
          },
          {
            method: "GET",
            url: "https://api.cloudflare.com/client/v4/accounts/account-1/workers/domains",
          },
        ]);
        expect(read("alchemy.args")).toBe("destroy --stage production --yes\n");
        expect(read("alchemy.env").split(" ")[0]).toBe("destroy");
        expect(first.printed).toContain("production: nothing left");
        fs.rmSync(fake("alchemy.args"));
        requests = [];
        const rerun = yield* run();
        expect(failureOf(rerun.exit)).toBe("");
        expect(rerun.printed).toContain("production: nothing left");
        expect(read("alchemy.args")).toBe("");
        expect(requests.map(({ method }) => method)).toStrictEqual(["GET"]);
      }),
  );

  effectIt.effect("fails naming each leftover", () =>
    Effect.gen(function* () {
      fs.writeFileSync(fake("keep-d1"), "");
      const { exit } = yield* run();
      expect(failureOf(exit)).toContain(
        "the destroy left D1 app-Database-production (db-1); custom domain app.example.com",
      );
    }),
  );

  effectIt.effect(
    "refuses, before any write, while a build of the Website runs",
    () =>
      Effect.gen(function* () {
        latest("running");
        const { exit } = yield* run();
        expect(failureOf(exit)).toContain(
          `build b1 of ${name}-website-production is running`,
        );
        expect(requests).toStrictEqual([]);
        expect(read("alchemy.args")).toBe("");
      }),
  );
});
