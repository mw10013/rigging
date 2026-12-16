import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { parseEnv } from "node:util";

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
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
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
  check,
  deploy,
  destroy,
  plansNoChanges,
  reset,
  runProblem,
  stageVariables,
  up,
  wait,
  writeWorkflow,
} from "./deployed-stage.ts";
import { s3CredentialsValue } from "./s3-credentials.ts";
import { workflowText } from "./workflow.ts";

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

const FAKES = {
  cf: `#!/bin/sh
case "$*" in
  "workers scripts search --name "*) cat "$DEVKIT_FAKES/scripts.json" ;;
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
echo "git $*" >> "$DEVKIT_FAKES/calls.log"
case "$*" in
  "fetch origin "*) ;;
  "remote get-url origin") echo "git@github.com:owner/baton.git" ;;
  "ls-remote origin main") printf 'c2\trefs/heads/main\n' ;;
  "show origin/"*)
    ref=\${2%%:*}
    if [ -f "$DEVKIT_FAKES/workflow.\${ref#origin/}" ]; then cat "$DEVKIT_FAKES/workflow.\${ref#origin/}"
    else echo "fatal: path does not exist in $ref" >&2; exit 128; fi ;;
  *) echo "unexpected git $*" >&2; exit 1 ;;
esac
`,
  alchemy: `#!/bin/sh
case "$1 $2" in
  "state ls")
    case "$3" in *-ci/*) rows=ci-rows ;; *) rows=rows ;; esac
    if [ -s "$DEVKIT_FAKES/$rows" ]; then cat "$DEVKIT_FAKES/$rows"
    else echo "error: $3: path does not exist" >&2; exit 1; fi
    exit 0 ;;
  "state cat") cat "$DEVKIT_FAKES/row.\${3##*/}"; exit 0 ;;
esac
echo "$*" >> "$DEVKIT_FAKES/alchemy.args"
echo "$DEVKIT_STAGE_RUN $API_KEY $API_SECRET" >> "$DEVKIT_FAKES/alchemy.env"
[ -n "$UPLOAD_S3" ] && printf '%s' "$UPLOAD_S3" > "$DEVKIT_FAKES/upload-s3"
echo "alchemy $1" >> "$DEVKIT_FAKES/calls.log"
case "$*" in *--config*) stack=ci ;; *) stack=app ;; esac
if [ "$stack" = ci ]; then
  printf '%s' "$RIGGING_STAGE_ENV" > "$DEVKIT_FAKES/stage-env"
  echo "$RIGGING_CI_REPO $GITHUB_TOKEN" > "$DEVKIT_FAKES/ci.env"
fi
if [ "$1" = plan ]; then
  cat "$DEVKIT_FAKES/$stack-plan.out" 2>/dev/null
  exit "$(cat "$DEVKIT_FAKES/$stack-plan.exit" 2>/dev/null || echo 0)"
fi
if [ "$1 $stack" = "destroy ci" ]; then
  rm -f "$DEVKIT_FAKES/ci-rows" "$DEVKIT_FAKES/token"
  echo '[]' > "$DEVKIT_FAKES/secrets.json"
  exit 0
fi
if [ "$1" = destroy ]; then
  rm -f "$DEVKIT_FAKES/rows" "$DEVKIT_FAKES"/d1.*
  echo '[]' > "$DEVKIT_FAKES/scripts.json"
  echo '[]' > "$DEVKIT_FAKES/namespaces.json"
  [ -f "$DEVKIT_FAKES/keep-d1" ] && cp "$DEVKIT_FAKES/keep-d1" "$DEVKIT_FAKES/d1.db-1"
  exit 0
fi
cp "$DEVKIT_FAKES/deployed.json" "$DEVKIT_FAKES/scripts.json"
`,
  gh: `#!/bin/sh
echo "gh $*" >> "$DEVKIT_FAKES/calls.log"
case "$1 $2" in
  "auth token")
    if [ -f "$DEVKIT_FAKES/gh-token" ]; then cat "$DEVKIT_FAKES/gh-token"
    else echo "You are not logged into any GitHub hosts" >&2; exit 1; fi ;;
  "run list")
    n=$(cat "$DEVKIT_FAKES/run-lists" 2>/dev/null || echo 0)
    echo $((n + 1)) > "$DEVKIT_FAKES/run-lists"
    if [ -f "$DEVKIT_FAKES/runs.$n.json" ]; then cat "$DEVKIT_FAKES/runs.$n.json"
    else cat "$DEVKIT_FAKES/runs.json"; fi ;;
  "workflow run") ;;
  "run watch") exit "$(cat "$DEVKIT_FAKES/watch-exit" 2>/dev/null || echo 0)" ;;
  "secret list") cat "$DEVKIT_FAKES/secrets.json" ;;
  *) echo "unexpected gh $*" >&2; exit 1 ;;
esac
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
    fs.writeFileSync(fake("runs.json"), "[]");
    fs.writeFileSync(fake("secrets.json"), "[]");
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

const useApp = () => {
  const { name, root: workspace } = app();
  const schemaModule = pathToFileURL(
    path.join(workspace, "node_modules/effect/dist/Schema.js"),
  ).href;
  let root = "";
  const FIELDS = `import * as Schema from ${JSON.stringify(schemaModule)};
export default Schema.Struct({
  API_KEY: Schema.NonEmptyString,
  API_SECRET: Schema.Redacted(Schema.String),
  CONTROL_TOKEN: Schema.optional(Schema.Redacted(Schema.String)),
});
`;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "rigging-app-"));
    fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name }));
    fs.mkdirSync(path.join(root, "stacks"));
    fs.writeFileSync(path.join(root, "stacks/stage-env.ts"), FIELDS);
    for (const stage of ["staging", "production"])
      fs.writeFileSync(
        path.join(root, `.env.${stage}`),
        `API_KEY=key\nAPI_SECRET=${SECRET}\nCONTROL_TOKEN=\n`,
      );
    vi.spyOn(process, "cwd").mockReturnValue(root);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  return {
    name,
    schemaModule,
    write: (file: string, text: string) => {
      fs.writeFileSync(path.join(root, file), text);
    },
  };
};

const S3_CREDENTIALS = {
  UPLOAD_S3: { access: "write", buckets: { staging: "baton-uploads" } },
  ARCHIVE_S3: { access: "read", buckets: { production: "baton-archive" } },
};

const withS3Credentials = (name: string) =>
  JSON.stringify({ name, rigging: { s3Credentials: S3_CREDENTIALS } });

const printing = (printed: string[]) =>
  Effect.provideService(Console.Console, {
    ...console,
    log: (line: string) => printed.push(line),
    error: (line: string) => printed.push(line),
  });

const runOf = (
  id: number,
  overrides: {
    readonly headSha?: string;
    readonly status?: string;
    readonly conclusion?: string;
  } = {},
) => ({
  databaseId: id,
  url: `https://github.com/owner/baton/actions/runs/${String(id)}`,
  headSha: overrides.headSha ?? `c${String(id)}`,
  status: overrides.status ?? "completed",
  conclusion: overrides.conclusion ?? "success",
});

describe("plansNoChanges", () => {
  it("reads Alchemy's summary line after its log prefix, colored or not", () => {
    expect(
      plansNoChanges(
        "[12:00:00.000] INFO: Plan\n[12:00:01.000] INFO: \u001B[1mPlan:\u001B[22m \u001B[2mno changes\u001B[22m\n",
      ),
    ).toBe(true);
    expect(plansNoChanges("Plan: no changes")).toBe(true);
  });

  it("is false for any change, an empty stack or no summary", () => {
    for (const output of [
      "[12:00:00.000] INFO: Plan: 1 to update\n[12:00:00.000] INFO: [StageSecret] update",
      "[12:00:00.000] INFO: Plan: 2 binding changes",
      "[12:00:00.000] INFO: Plan: no resources",
      "",
    ])
      expect(plansNoChanges(output)).toBe(false);
  });
});

describe("runProblem", () => {
  const problemOf = (run?: ReturnType<typeof runOf>) =>
    runProblem("staging", "owner/baton", Option.fromUndefinedOr(run));

  it("is none once the latest run succeeded, and while it is unfinished", () => {
    expect(problemOf(runOf(5))).toStrictEqual(Option.none());
    for (const status of ["queued", "in_progress", "waiting"])
      expect(problemOf(runOf(5, { status, conclusion: "" }))).toStrictEqual(
        Option.none(),
      );
  });

  it("names a failed run's log, and up when no run exists", () => {
    expect(problemOf(runOf(5, { conclusion: "failure" }))).toStrictEqual(
      Option.some(
        "the latest run 5 ended failure; read gh run view 5 --repo owner/baton --log-failed",
      ),
    );
    expect(problemOf()).toStrictEqual(
      Option.some(
        "no rigging-deploy.yml run on main; run vp run stage up staging",
      ),
    );
  });
});

describe("check", () => {
  const { fake, read } = useFakes();
  const { name, write } = useApp();
  const ciStack = path.join(import.meta.dirname, "ci-stack.ts");
  const checked = (env: Record<string, string> = {}) => {
    const printed: string[] = [];
    return Effect.runPromiseExit(
      check("staging").pipe(
        Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnvRecord(env))),
        Effect.provide(NodeServices.layer),
        printing(printed),
      ),
    ).then((exit) => ({ exit, printed: printed.join("\n") }));
  };

  beforeEach(() => {
    fs.writeFileSync(fake("gh-token"), "gh-token-1\n");
    fs.writeFileSync(fake("workflow.main"), workflowText([]));
    fs.writeFileSync(fake("runs.json"), JSON.stringify([runOf(5)]));
    fs.writeFileSync(
      fake("ci-plan.out"),
      "[12:00:00.000] INFO: Plan: no changes\n",
    );
    fs.writeFileSync(
      fake("app-plan.out"),
      "[12:00:00.000] INFO: Plan: 1 to update\n",
    );
  });

  it("plans the CI stack with the values up writes and the app stack with the app's, under the check run, and passes", async () => {
    const { exit, printed } = await checked();
    expect(failureOf(exit)).toBe("");
    expect(read("alchemy.args")).toBe(
      `plan --config ${ciStack} --stage staging\nplan --stage staging\n`,
    );
    expect(read("alchemy.env")).toBe(`check  \ncheck key ${SECRET}\n`);
    expect(parseEnv(read("stage-env"))).toStrictEqual({
      API_KEY: "key",
      API_SECRET: SECRET,
    });
    expect(read("ci.env")).toBe("owner/baton gh-token-1\n");
    expect(printed).toContain("staging: run 5 of c5 success");
    expect(printed).toContain(
      `staging: the workflow is rigging's, ${name}-ci matches .env.staging and the plan succeeds`,
    );
    expect(printed).not.toContain(SECRET);
  });

  it("plans the app stack with a placeholder for each S3 credential the stage has a bucket for, since only the secret holds the minted value", async () => {
    write("package.json", withS3Credentials(name));
    const { exit } = await checked({ CLOUDFLARE_ACCOUNT_ID: "account-1" });
    expect(failureOf(exit)).toBe("");
    expect(read("upload-s3")).toBe(
      s3CredentialsValue("account-1", "baton-uploads", {
        id: "rigging-check",
        value: "rigging-check",
      }),
    );
    expect(parseEnv(read("stage-env"))).toStrictEqual({
      API_KEY: "key",
      API_SECRET: SECRET,
    });
  });

  it("passes while the latest run is unfinished, pointing at stage wait", async () => {
    fs.writeFileSync(
      fake("runs.json"),
      JSON.stringify([runOf(6, { status: "in_progress", conclusion: "" })]),
    );
    const { exit, printed } = await checked();
    expect(failureOf(exit)).toBe("");
    expect(printed).toContain(
      "staging: run 6 of c6 in_progress; wait for it with vp run stage wait staging",
    );
  });

  for (const [problem, arrange] of [
    [
      "origin/main lacks .github/workflows/rigging-deploy.yml",
      () => {
        fs.rmSync(fake("workflow.main"));
      },
    ],
    [
      `-ci differs from .env.staging or rigging's token; run vp run stage up staging`,
      () => {
        fs.writeFileSync(
          fake("ci-plan.out"),
          "[12:00:00.000] INFO: Plan: 1 to update\n[12:00:00.000] INFO: [StageSecret] update\n",
        );
      },
    ],
    [
      "-ci fails",
      () => {
        fs.writeFileSync(fake("ci-plan.exit"), "1");
      },
    ],
    [
      "staging: the plan fails",
      () => {
        fs.writeFileSync(fake("app-plan.exit"), "1");
      },
    ],
    [
      "the latest run 5 ended failure; read gh run view 5 --repo owner/baton --log-failed",
      () => {
        fs.writeFileSync(
          fake("runs.json"),
          JSON.stringify([runOf(5, { conclusion: "failure" })]),
        );
      },
    ],
    [
      "no rigging-deploy.yml run on main; run vp run stage up staging",
      () => {
        fs.writeFileSync(fake("runs.json"), "[]");
      },
    ],
  ] as const)
    it(`fails naming ${problem}`, async () => {
      arrange();
      const { exit } = await checked();
      expect(failureOf(exit)).toContain(problem);
      expect(failureOf(exit)).not.toContain(SECRET);
    });
});

describe("up", () => {
  const { fake, read } = useFakes();
  const { name, schemaModule, write } = useApp();
  const ciStack = path.join(import.meta.dirname, "ci-stack.ts");
  const committed = (branch: string, text = workflowText([])) => {
    fs.writeFileSync(fake(`workflow.${branch}`), text);
  };
  const calls = () => read("calls.log").trimEnd().split("\n");

  const runUp = (
    stage: "staging" | "production",
    options: { readonly dryRun?: boolean; readonly confirmed?: boolean } = {},
    env: Record<string, string> = {},
  ) => {
    const printed: string[] = [];
    return Effect.runPromiseExit(
      up(stage, {
        dryRun: options.dryRun ?? false,
        confirmed: options.confirmed ?? false,
      }).pipe(
        Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnvRecord(env))),
        Effect.provide(NodeServices.layer),
        printing(printed),
      ),
    ).then((exit) => ({ exit, printed: printed.join("\n") }));
  };

  beforeEach(() => {
    fs.writeFileSync(fake("gh-token"), "gh-token-1\n");
    fs.writeFileSync(fake("runs.0.json"), JSON.stringify([runOf(1)]));
    fs.writeFileSync(fake("runs.json"), JSON.stringify([runOf(2), runOf(1)]));
    committed("main");
  });

  it("deploys the CI stack with the stage's values, the repository and the GitHub CLI's token, then dispatches the workflow on main and follows the run it started", async () => {
    const { exit, printed } = await runUp("staging");
    expect(failureOf(exit)).toBe("");
    expect(read("alchemy.args")).toBe(
      `deploy --config ${ciStack} --stage staging --yes\n`,
    );
    expect(fs.existsSync(ciStack)).toBe(true);
    expect(read("alchemy.env").split(" ")[0]).toBe("up");
    expect(parseEnv(read("stage-env"))).toStrictEqual({
      API_KEY: "key",
      API_SECRET: SECRET,
    });
    expect(read("ci.env")).toBe("owner/baton gh-token-1\n");
    expect(calls()).toStrictEqual([
      "git remote get-url origin",
      "gh auth token",
      "git fetch origin main",
      "git show origin/main:.github/workflows/rigging-deploy.yml",
      "alchemy deploy",
      "gh run list --repo owner/baton --workflow rigging-deploy.yml --branch main --limit 20 --json databaseId,url,headSha,status,conclusion --event workflow_dispatch",
      "gh workflow run rigging-deploy.yml --repo owner/baton --ref main",
      "gh run list --repo owner/baton --workflow rigging-deploy.yml --branch main --limit 20 --json databaseId,url,headSha,status,conclusion --event workflow_dispatch",
      "gh run watch 2 --repo owner/baton --exit-status",
    ]);
    expect(printed).toContain("staging: up; run 2 deployed main");
    expect(printed).not.toContain(SECRET);
  });

  it("names the S3 credentials the CI stack mints for the stage, and none it has no bucket for", async () => {
    write("package.json", withS3Credentials(name));
    const { exit, printed } = await runUp("staging");
    expect(failureOf(exit)).toBe("");
    expect(printed).toContain(
      "staging: rigging mints S3 credentials UPLOAD_S3 (write on baton-uploads)",
    );
    expect(printed).not.toContain("ARCHIVE_S3");
  });

  for (const [where, variable, arrange] of [
    [
      ".env.<stage>",
      "UPLOAD_S3",
      () => {
        write(
          ".env.staging",
          `API_KEY=key\nAPI_SECRET=${SECRET}\nUPLOAD_S3=${SECRET}\n`,
        );
      },
    ],
    [
      "the stage's fields",
      "ARCHIVE_S3",
      () => {
        write(
          "stacks/stage-env.ts",
          `import * as Schema from ${JSON.stringify(schemaModule)};
export default Schema.Struct({
  API_KEY: Schema.NonEmptyString,
  API_SECRET: Schema.Redacted(Schema.String),
  ARCHIVE_S3: Schema.optional(Schema.String),
});
`,
        );
      },
    ],
  ] as const)
    it(`refuses, before any write, a declared S3 credential that ${where} also holds, naming it and never a value`, async () => {
      write("package.json", withS3Credentials(name));
      arrange();
      const { exit } = await runUp("staging");
      expect(failureOf(exit)).toContain(
        `.env.staging or stacks/stage-env.ts holds ${variable}, which package.json's rigging.s3Credentials declares`,
      );
      expect(failureOf(exit)).not.toContain(SECRET);
      expect(read("calls.log")).toBe("");
    });

  it("keeps a GitHub token the shell already holds", async () => {
    const { exit } = await runUp(
      "staging",
      {},
      { GITHUB_TOKEN: "shell-token" },
    );
    expect(failureOf(exit)).toBe("");
    expect(calls()).not.toContain("gh auth token");
  });

  it("refuses, before any write, when origin's main lacks rigging's workflow or holds another", async () => {
    for (const workflow of [undefined, workflowText(["docs/**"])]) {
      fs.rmSync(fake("workflow.main"));
      if (workflow !== undefined) committed("main", workflow);
      const { exit } = await runUp("staging");
      expect(failureOf(exit)).toContain(
        workflow === undefined
          ? "origin/main lacks .github/workflows/rigging-deploy.yml"
          : "origin/main holds a .github/workflows/rigging-deploy.yml that is not rigging's",
      );
      expect(failureOf(exit)).toContain(
        "Run vp run stage workflow, commit the file and push it to main, then rerun",
      );
      expect(read("alchemy.args")).toBe("");
      expect(calls()).not.toContain(
        "gh workflow run rigging-deploy.yml --repo owner/baton --ref main",
      );
      committed("main");
    }
  });

  it("writes production only with --confirm production, and only once origin's production and main both hold the workflow", async () => {
    committed("production");
    const unconfirmed = await runUp("production");
    expect(failureOf(unconfirmed.exit)).toContain(
      "up production writes production's token and secret only with --confirm production",
    );
    expect(read("calls.log")).toBe("");
    fs.rmSync(fake("workflow.main"));
    expect(
      failureOf((await runUp("production", { confirmed: true })).exit),
    ).toContain(
      "origin/main lacks .github/workflows/rigging-deploy.yml. Run vp run stage workflow, commit the file and push it to production and main",
    );
    expect(read("alchemy.args")).toBe("");
    committed("main");
    const { exit, printed } = await runUp("production", { confirmed: true });
    expect(failureOf(exit)).toBe("");
    expect(read("alchemy.args")).toBe(
      `deploy --config ${ciStack} --stage production --yes\n`,
    );
    expect(calls()).toContain(
      "gh workflow run rigging-deploy.yml --repo owner/baton --ref production",
    );
    expect(printed).toContain("production: up; run 2 deployed production");
  });

  it("plans the CI stack on a dry run with the check run, names only, and deploys and dispatches nothing", async () => {
    const { exit, printed } = await runUp("staging", { dryRun: true });
    expect(failureOf(exit)).toBe("");
    expect(read("alchemy.args")).toBe(
      `plan --config ${ciStack} --stage staging\n`,
    );
    expect(read("alchemy.env").split(" ")[0]).toBe("check");
    expect(
      calls().filter(
        (call) => call.startsWith("gh run") || call.startsWith("gh workflow"),
      ),
    ).toStrictEqual([]);
    expect(printed).toContain(
      `staging: up would deploy ${name}-ci as planned, then dispatch rigging-deploy.yml on main and follow the run`,
    );
  });

  it("fails naming the run and its log when the run fails", async () => {
    fs.writeFileSync(fake("watch-exit"), "1");
    expect(failureOf((await runUp("staging")).exit)).toContain(
      "run 2 failed; read gh run view 2 --repo owner/baton --log-failed",
    );
  });

  it("fails naming the GitHub CLI's login when it has no token, before any write", async () => {
    fs.rmSync(fake("gh-token"));
    expect(failureOf((await runUp("staging")).exit)).toContain(
      "gh auth token failed; run gh auth login",
    );
    expect(read("alchemy.args")).toBe("");
  });

  it("names a value no dotenv can hold, never the value, and writes nothing", async () => {
    write(".env.staging", `API_KEY="x'y\`z\nAPI_SECRET=${SECRET}\n`);
    const message = failureOf((await runUp("staging")).exit);
    expect(message).toContain(
      ".env.staging holds API_KEY, whose value no dotenv can hold",
    );
    expect(message).not.toContain("x'y");
    expect(read("calls.log")).toBe("");
  });

  it("refuses a stage-env module without a default export, or whose default is no Struct", async () => {
    for (const source of [
      "export const fields = {};\n",
      `import * as Schema from ${JSON.stringify(schemaModule)};\nexport default Schema.String;\n`,
    ]) {
      write("stacks/stage-env.ts", source);
      expect(failureOf((await runUp("staging")).exit)).toContain(
        "must export a Schema.Struct of the stage's fields as its default",
      );
    }
    expect(read("calls.log")).toBe("");
  });

  effectIt.effect(
    "fails naming the workflow when no run starts after the dispatch",
    () =>
      Effect.gen(function* () {
        fs.writeFileSync(fake("runs.json"), JSON.stringify([runOf(1)]));
        const fiber = yield* Effect.forkChild(
          up("staging", { dryRun: false, confirmed: false }).pipe(
            Effect.provide(
              ConfigProvider.layer(ConfigProvider.fromEnvRecord({})),
            ),
            Effect.provide(NodeServices.layer),
            printing([]),
            Effect.exit,
          ),
        );
        while (fiber.pollUnsafe() === undefined) {
          yield* Effect.promise(() => sleep(10));
          yield* TestClock.adjust(Duration.seconds(30));
        }
        expect(failureOf(yield* Fiber.join(fiber))).toContain(
          "no run of rigging-deploy.yml on main started within 2m of the dispatch",
        );
        expect(calls()).not.toContain(
          "gh run watch 1 --repo owner/baton --exit-status",
        );
      }),
  );
});

describe("wait", () => {
  const { fake, read } = useFakes();
  const calls = () => read("calls.log").trimEnd().split("\n");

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
      yield* TestClock.adjust(Duration.seconds(1));
    }
    return { exit: yield* Fiber.join(fiber), printed, errors };
  });

  effectIt.effect(
    "follows the run of origin's main head once it starts, and prints its id when it succeeds",
    () =>
      Effect.gen(function* () {
        fs.writeFileSync(fake("runs.0.json"), JSON.stringify([runOf(1)]));
        fs.writeFileSync(
          fake("runs.json"),
          JSON.stringify([runOf(2, { status: "in_progress" }), runOf(1)]),
        );
        const { exit, printed, errors } = yield* run;
        expect(failureOf(exit)).toBe("");
        expect(printed).toStrictEqual(["2"]);
        expect(errors).toStrictEqual([
          "stage: waiting for the run of main c2",
          "stage: following run 2: https://github.com/owner/baton/actions/runs/2",
        ]);
        expect(calls()).toContain(
          "gh run watch 2 --repo owner/baton --exit-status",
        );
      }),
  );

  effectIt.effect("names the failed run and its log", () =>
    Effect.gen(function* () {
      fs.writeFileSync(fake("runs.json"), JSON.stringify([runOf(2)]));
      fs.writeFileSync(fake("watch-exit"), "1");
      const { exit, printed } = yield* run;
      expect(failureOf(exit)).toContain(
        "run 2 failed; read gh run view 2 --repo owner/baton --log-failed",
      );
      expect(printed).toStrictEqual([]);
    }),
  );

  effectIt.effect(
    "says no run of the commit started, naming deployPathsIgnore, when none appears",
    () =>
      Effect.gen(function* () {
        fs.writeFileSync(fake("runs.json"), JSON.stringify([runOf(1)]));
        const { exit } = yield* run;
        expect(failureOf(exit)).toContain(
          "no run of rigging-deploy.yml for main c2 started within 2m; a push that changes only paths rigging.deployPathsIgnore matches starts none",
        );
        expect(calls().some((call) => call.startsWith("gh run watch"))).toBe(
          false,
        );
      }),
  );
});

const useCloudflare = (fake: (file: string) => string) => {
  const { name } = app();
  let requests: { readonly method: string; readonly url: string }[] = [];
  const fetch: typeof globalThis.fetch = (input, init) => {
    const request = new Request(input, init);
    requests.push({ method: request.method, url: request.url });
    const { pathname } = new URL(request.url);
    return Promise.resolve(
      Response.json({
        result: pathname.endsWith("/tokens")
          ? fs.existsSync(fake("token"))
            ? [{ name: `rigging ${name} production` }, { name: "other" }]
            : [{ name: "other" }]
          : fs.existsSync(fake("d1.db-1"))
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
  beforeEach(() => {
    requests = [];
  });
  return {
    requests: () => requests,
    provide: <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(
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
      ),
  };
};

const useStage = (
  fake: (file: string) => string,
  stage: "staging" | "production",
) => {
  const { name } = app();
  beforeEach(() => {
    const row = (file: string, value: unknown) => {
      fs.writeFileSync(fake(`row.${file}`), JSON.stringify(value));
    };
    fs.writeFileSync(
      fake("rows"),
      ["Website", "Database", "Secret", "output"]
        .map((file) => `${name}/${stage}/${file}`)
        .join("\n"),
    );
    fs.writeFileSync(
      fake("ci-rows"),
      ["DeployToken", "StageSecret", "output"]
        .map((file) => `${name}-ci/${stage}/${file}`)
        .join("\n"),
    );
    row("Website", {
      fqn: "Website",
      resourceType: "Cloudflare.Worker",
      attr: {
        workerName: `${name}-website-${stage}`,
        domain: { name: "app.example.com", aliases: [], redirects: [] },
      },
    });
    row("Database", {
      fqn: "Database",
      resourceType: "Cloudflare.D1Database",
      attr: { databaseId: "db-1", databaseName: `app-Database-${stage}` },
    });
    row("Secret", {
      fqn: "Secret",
      resourceType: "Alchemy.Random",
      attr: { text: SECRET },
    });
    fs.writeFileSync(fake("d1.db-1"), "");
    fs.writeFileSync(fake("token"), "");
    fs.writeFileSync(fake("gh-token"), "gh-token-1\n");
    fs.writeFileSync(
      fake("secrets.json"),
      JSON.stringify([
        { name: `RIGGING_${stage.toUpperCase()}` },
        { name: "OTHER" },
      ]),
    );
    fs.writeFileSync(fake("scripts.json"), website(stage, "tag-old"));
    fs.writeFileSync(
      fake("namespaces.json"),
      JSON.stringify([
        {
          name: `${name}-website-${stage}_Actor`,
          script: `${name}-website-${stage}`,
        },
        { name: "other_Actor", script: "other" },
      ]),
    );
  });
};

describe("destroy", () => {
  const { fake, read } = useFakes();
  const { name } = app();
  const cloudflare = useCloudflare(fake);
  useStage(fake, "production");
  const ciStack = path.join(import.meta.dirname, "ci-stack.ts");
  const stateOf = `${name}/production`;
  const run = (dryRun = false) =>
    Effect.gen(function* () {
      const printed: string[] = [];
      const errors: string[] = [];
      const exit = yield* destroy("production", {
        dryRun,
        run: "destroy",
      }).pipe(
        cloudflare.provide,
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

  effectIt.effect(
    "prints the inventory and its steps by name, and changes nothing, on a dry run",
    () =>
      Effect.gen(function* () {
        const { exit, printed } = yield* run(true);
        expect(failureOf(exit)).toBe("");
        for (const shown of [
          `${stateOf}/output`,
          `${name}-ci/production/StageSecret`,
          `Worker ${name}-website-production, on app.example.com`,
          "D1 app-Database-production",
          `Durable Object namespace ${name}-website-production_Actor`,
          "Secret: Alchemy.Random, state only",
          "alchemy destroy --stage production",
          `alchemy destroy of ${name}-ci --stage production, which revokes the API token rigging ${name} production and the S3 credential tokens named after it and deletes the repository secret RIGGING_PRODUCTION`,
        ])
          expect(printed).toContain(shown);
        expect(printed).not.toContain("other_Actor");
        expect(printed).not.toContain(SECRET);
        expect(cloudflare.requests()).toStrictEqual([]);
        expect(read("alchemy.args")).toBe("");
      }),
  );

  effectIt.effect(
    "destroys the app stack, then the CI stack with the GitHub CLI's token, under the destroy run, finds nothing left, and converges on a rerun",
    () =>
      Effect.gen(function* () {
        const first = yield* run();
        expect(failureOf(first.exit)).toBe("");
        expect(read("alchemy.args")).toBe(
          `destroy --stage production --yes\ndestroy --config ${ciStack} --stage production --yes\n`,
        );
        expect(read("alchemy.env")).toBe("destroy  \ndestroy  \n");
        expect(read("ci.env")).toBe(" gh-token-1\n");
        expect(
          cloudflare
            .requests()
            .map(({ method, url }) => [method, new URL(url).pathname]),
        ).toStrictEqual([
          ["GET", "/client/v4/accounts/account-1/workers/domains"],
          ["GET", "/client/v4/accounts/account-1/tokens"],
        ]);
        expect(first.printed).toContain("production: nothing left");
        fs.rmSync(fake("alchemy.args"));
        const rerun = yield* run();
        expect(failureOf(rerun.exit)).toBe("");
        expect(rerun.printed).toContain("production: nothing left");
        expect(read("alchemy.args")).toBe("");
      }),
  );

  effectIt.effect(
    "fails naming each leftover, the token and the secret included",
    () =>
      Effect.gen(function* () {
        fs.writeFileSync(fake("keep-d1"), "");
        fs.writeFileSync(fake("ci-rows"), "");
        const { exit } = yield* run();
        expect(failureOf(exit)).toContain(
          `the destroy left D1 app-Database-production (db-1); custom domain app.example.com; API token rigging ${name} production; repository secret RIGGING_PRODUCTION`,
        );
        expect(read("alchemy.args")).toBe("destroy --stage production --yes\n");
      }),
  );

  effectIt.effect(
    "refuses, before any write, while a deploy run of the branch is unfinished",
    () =>
      Effect.gen(function* () {
        fs.writeFileSync(
          fake("runs.json"),
          JSON.stringify([runOf(7, { status: "queued", conclusion: "" })]),
        );
        const { exit } = yield* run();
        expect(failureOf(exit)).toContain(
          "rigging-deploy.yml run 7 on production is queued, and its deploy would race the destroy; wait for it with gh run watch 7 --repo owner/baton, then rerun",
        );
        expect(cloudflare.requests()).toStrictEqual([]);
        expect(read("alchemy.args")).toBe("");
      }),
  );
});

describe("reset", () => {
  const { fake, read } = useFakes();
  const cloudflare = useCloudflare(fake);
  useStage(fake, "staging");
  const calls = () => read("calls.log").trimEnd().split("\n");
  const run = () => {
    const printed: string[] = [];
    return Effect.runPromiseExit(
      reset("staging").pipe(
        cloudflare.provide,
        Effect.provide(NodeServices.layer),
        printing(printed),
      ),
    ).then((exit) => ({ exit, printed: printed.join("\n") }));
  };

  beforeEach(() => {
    fs.writeFileSync(fake("workflow.main"), workflowText([]));
    fs.writeFileSync(fake("runs.0.json"), JSON.stringify([runOf(1)]));
    fs.writeFileSync(fake("runs.1.json"), JSON.stringify([runOf(1)]));
    fs.writeFileSync(
      fake("runs.json"),
      JSON.stringify([
        runOf(2, { status: "in_progress", conclusion: "" }),
        runOf(1),
      ]),
    );
  });

  it("destroys only the app stack under the reset run, keeping the token and secret, then dispatches main and follows the run", async () => {
    const { exit, printed } = await run();
    expect(failureOf(exit)).toBe("");
    expect(read("alchemy.args")).toBe("destroy --stage staging --yes\n");
    expect(read("alchemy.env")).toBe("reset  \n");
    expect(fs.existsSync(fake("ci-rows"))).toBe(true);
    expect(calls()).not.toContain(
      "gh secret list --repo owner/baton --json name",
    );
    expect(calls().slice(-3)).toStrictEqual([
      "gh workflow run rigging-deploy.yml --repo owner/baton --ref main",
      "gh run list --repo owner/baton --workflow rigging-deploy.yml --branch main --limit 20 --json databaseId,url,headSha,status,conclusion --event workflow_dispatch",
      "gh run watch 2 --repo owner/baton --exit-status",
    ]);
    expect(printed).toContain("staging: nothing left");
    expect(printed).toContain("staging: reset; run 2 deployed main");
  });

  it("refuses before destroying when origin's main lacks the workflow", async () => {
    fs.rmSync(fake("workflow.main"));
    const { exit } = await run();
    expect(failureOf(exit)).toContain(
      "origin/main lacks .github/workflows/rigging-deploy.yml",
    );
    expect(read("alchemy.args")).toBe("");
  });
});

describe("deploy", () => {
  const { name, root: workspace } = app();
  const schemaModule = pathToFileURL(
    path.join(workspace, "node_modules/effect/dist/Schema.js"),
  ).href;
  let root = "";

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "rigging-app-"));
    fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name }));
    fs.mkdirSync(path.join(root, "stacks"));
    fs.writeFileSync(
      path.join(root, "stacks/stage-env.ts"),
      `import * as Schema from ${JSON.stringify(schemaModule)};
export default Schema.Struct({
  API_KEY: Schema.NonEmptyString,
  REGION: Schema.String,
  API_SECRET: Schema.Redacted(Schema.String),
  PEM: Schema.Redacted(Schema.String),
  CONTROL_TOKEN: Schema.optional(Schema.Redacted(Schema.String)),
});
`,
    );
    vi.spyOn(process, "cwd").mockReturnValue(root);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  interface Spawned {
    readonly command: string;
    readonly args: readonly string[];
    readonly env: Record<string, unknown>;
  }
  const run = (env: Record<string, string>, exitCode = 0) => {
    const events: (string | Spawned)[] = [];
    const spawner = ChildProcessSpawner.make((command) =>
      Effect.sync(() => {
        if (command._tag === "StandardCommand")
          events.push({
            command: command.command,
            args: command.args.map(String),
            env: { ...command.options.env },
          });
        const code = ChildProcessSpawner.ExitCode(exitCode);
        return ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(1),
          exitCode: Effect.succeed(code),
          exitStatus: Effect.succeed({ _tag: "Exited", code }),
          isRunning: Effect.succeed(false),
          kill: () => Effect.void,
          stdin: Sink.drain,
          stdout: Stream.empty,
          stderr: Stream.empty,
          all: Stream.empty,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
          unref: Effect.succeed(Effect.void),
        });
      }),
    );
    const exit = Effect.runPromiseExit(
      deploy("staging").pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnvRecord(env))),
        Effect.provideService(Console.Console, {
          ...console,
          log: (line: string) => events.push(line),
          error: (line: string) => events.push(line),
        }),
      ),
    );
    return exit.then((result) => ({ result, events }));
  };

  const CREDENTIALS = [
    `CLOUDFLARE_API_TOKEN=cf-token`,
    `CLOUDFLARE_ACCOUNT_ID=account-1`,
  ];
  const FIELDS = [
    `API_KEY=key`,
    `REGION=eu`,
    `API_SECRET=${SECRET}`,
    `CONTROL_TOKEN=`,
    `PEM="-----BEGIN-----\nabc%def\n-----END-----"`,
  ];
  const DOTENV = [...CREDENTIALS, ...FIELDS].join("\n");

  it("masks only the API token and the secret fields before anything else prints, then deploys with the credentials, the set fields and the deploy run", async () => {
    const { result, events } = await run({ RIGGING_STAGE_ENV: DOTENV });
    expect(Exit.isSuccess(result)).toBe(true);
    const [masks, spawned, ...rest] = events;
    expect(
      typeof masks === "string" && masks.split("\n").toSorted(),
    ).toStrictEqual(
      [
        "::add-mask::cf-token",
        `::add-mask::${SECRET}`,
        "::add-mask::-----BEGIN-----%0Aabc%25def%0A-----END-----",
        "::add-mask::-----BEGIN-----",
        "::add-mask::abc%25def",
        "::add-mask::-----END-----",
      ].toSorted(),
    );
    expect(spawned).toStrictEqual({
      command: "alchemy",
      args: ["deploy", "--stage", "staging", "--yes"],
      env: {
        API_KEY: "key",
        REGION: "eu",
        API_SECRET: SECRET,
        PEM: "-----BEGIN-----\nabc%def\n-----END-----",
        CLOUDFLARE_API_TOKEN: "cf-token",
        CLOUDFLARE_ACCOUNT_ID: "account-1",
        RIGGING_STAGE_ENV: undefined,
        DEVKIT_STAGE_RUN: "deploy",
      },
    });
    expect(rest).toStrictEqual([]);
  });

  it("fails naming the variable, printing and spawning nothing, when it is unset, empty or holds no variables", async () => {
    for (const env of [
      {} as Record<string, string>,
      { RIGGING_STAGE_ENV: "" },
      { RIGGING_STAGE_ENV: "# comment only\n" },
    ]) {
      const { result, events } = await run(env);
      expect(failureOf(result)).toContain(
        "RIGGING_STAGE_ENV is unset or holds no variables",
      );
      expect(events).toStrictEqual([]);
    }
  });

  it("fails naming each missing credential, printing and spawning nothing", async () => {
    for (const [lines, missing] of [
      [[CREDENTIALS[1], ...FIELDS], "CLOUDFLARE_API_TOKEN"],
      [
        [`CLOUDFLARE_API_TOKEN=`, CREDENTIALS[1], ...FIELDS],
        "CLOUDFLARE_API_TOKEN",
      ],
      [[CREDENTIALS[0], ...FIELDS], "CLOUDFLARE_ACCOUNT_ID"],
      [FIELDS, "CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID"],
    ] as const) {
      const { result, events } = await run({
        RIGGING_STAGE_ENV: lines.join("\n"),
      });
      expect(failureOf(result)).toContain(
        `RIGGING_STAGE_ENV lacks ${missing},`,
      );
      expect(events).toStrictEqual([]);
    }
  });

  it("fails printing and spawning nothing when a field is invalid or undeclared, the run variable included", async () => {
    for (const [extra, problem] of [
      [`API_KEY=`, "lacks or has invalid API_KEY"],
      [`EXTRA=1`, "holds EXTRA, which stacks/stage-env.ts does not declare"],
      [
        `DEVKIT_STAGE_RUN=destroy`,
        "holds DEVKIT_STAGE_RUN, which stacks/stage-env.ts does not declare",
      ],
    ] as const) {
      const { result, events } = await run({
        RIGGING_STAGE_ENV: `${DOTENV}\n${extra}`,
      });
      expect(failureOf(result)).toContain(`RIGGING_STAGE_ENV ${problem}`);
      expect(events).toStrictEqual([]);
    }
  });

  describe("with S3 credentials", () => {
    const UPLOAD_S3 = JSON.stringify({
      endpoint: "https://account-1.r2.cloudflarestorage.com",
      bucketName: "baton-uploads",
      region: "auto",
      accessKeyId: "token-id",
      secretAccessKey: "s3-secret-access-key",
    });
    beforeEach(() => {
      fs.writeFileSync(
        path.join(root, "package.json"),
        withS3Credentials(name),
      );
    });

    it("takes the stage's declared credentials as rigging's, not the app's fields, masks each value and its secret access key, and deploys with them", async () => {
      const { result, events } = await run({
        RIGGING_STAGE_ENV: `${DOTENV}\nUPLOAD_S3='${UPLOAD_S3}'`,
      });
      expect(failureOf(result)).toBe("");
      const [masks, spawned] = events;
      expect(typeof masks === "string" && masks.split("\n")).toEqual(
        expect.arrayContaining([
          "::add-mask::cf-token",
          `::add-mask::${UPLOAD_S3}`,
          "::add-mask::s3-secret-access-key",
        ]),
      );
      expect(typeof spawned === "object" && spawned.env).toMatchObject({
        UPLOAD_S3,
        API_KEY: "key",
      });
    });

    it("fails naming a declared credential the secret lacks or holds unreadable, pointing at stage up, printing and spawning nothing", async () => {
      for (const [extra, problem] of [
        [
          "",
          "RIGGING_STAGE_ENV lacks UPLOAD_S3, which package.json's rigging.s3Credentials declares for staging; run vp run stage up staging",
        ],
        ["UPLOAD_S3=", "RIGGING_STAGE_ENV lacks UPLOAD_S3,"],
        [
          `UPLOAD_S3=${SECRET}`,
          "RIGGING_STAGE_ENV holds UPLOAD_S3, which is not S3 credentials; run vp run stage up staging",
        ],
      ] as const) {
        const { result, events } = await run({
          RIGGING_STAGE_ENV: `${DOTENV}\n${extra}`,
        });
        expect(failureOf(result)).toContain(problem);
        expect(failureOf(result)).not.toContain(SECRET);
        expect(events).toStrictEqual([]);
      }
    });

    it("refuses a declared credential the stage's fields also declare", async () => {
      fs.writeFileSync(
        path.join(root, "stacks/stage-env.ts"),
        fs
          .readFileSync(path.join(root, "stacks/stage-env.ts"), "utf8")
          .replace(
            "API_KEY:",
            "UPLOAD_S3: Schema.optional(Schema.String),\n  API_KEY:",
          ),
      );
      const { result, events } = await run({
        RIGGING_STAGE_ENV: `${DOTENV}\nUPLOAD_S3='${UPLOAD_S3}'`,
      });
      expect(failureOf(result)).toContain(
        "RIGGING_STAGE_ENV or stacks/stage-env.ts holds UPLOAD_S3, which package.json's rigging.s3Credentials declares",
      );
      expect(events).toStrictEqual([]);
    });
  });

  it("fails when alchemy deploy exits non-zero, after masking", async () => {
    const { result, events } = await run({ RIGGING_STAGE_ENV: DOTENV }, 1);
    expect(failureOf(result)).toContain(
      "alchemy deploy --stage staging --yes exited 1",
    );
    expect(events[0]).toContain(`::add-mask::${SECRET}`);
  });
});

describe("writeWorkflow", () => {
  let root = "";

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "rigging-app-"));
    fs.writeFileSync(
      path.join(root, "package.json"),
      JSON.stringify({
        name: "app",
        rigging: { deployPathsIgnore: ["docs/**"] },
      }),
    );
    vi.spyOn(process, "cwd").mockReturnValue(root);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("writes the workflow for package.json's globs, and a rerun writes the same file", async () => {
    const file = path.join(root, ".github/workflows/rigging-deploy.yml");
    for (const _ of [1, 2]) {
      const exit = await Effect.runPromiseExit(
        writeWorkflow().pipe(
          Effect.provide(NodeServices.layer),
          Effect.provideService(Console.Console, {
            ...console,
            log: () => undefined,
          }),
        ),
      );
      expect(failureOf(exit)).toBe("");
      expect(fs.readFileSync(file, "utf8")).toBe(workflowText(["docs/**"]));
    }
  });
});
