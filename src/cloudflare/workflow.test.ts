import { runInNewContext } from "node:vm";

import { describe, expect, it } from "vite-plus/test";

import { secretOf, workflowText } from "./workflow.ts";

const HEAD = `# Written by rigging stage workflow from package.json. Change rigging.deployPathsIgnore there and rerun it.
name: rigging deploy

on:
  push:
    branches: [main, production]
`;

const TAIL = `  workflow_dispatch:

concurrency:
  group: rigging-deploy-\${{ github.ref_name }}
  cancel-in-progress: false

permissions:
  contents: read

jobs:
  deploy:
    if: github.ref == 'refs/heads/main' || github.ref == 'refs/heads/production'
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - uses: pnpm/action-setup@v6
      - uses: actions/setup-node@v7
        with:
          node-version-file: package.json
          cache: pnpm
      - run: pnpm install --frozen-lockfile
      - run: pnpm exec rigging stage deploy \${{ github.ref_name == 'production' && 'production' || 'staging' }}
        env:
          RIGGING_STAGE_ENV: \${{ github.ref_name == 'production' && secrets.RIGGING_PRODUCTION || github.ref_name == 'main' && secrets.RIGGING_STAGING || '' }}
`;

describe("workflowText", () => {
  it("deploys main as staging and production as production, one run per branch at a time, on push or dispatch", () => {
    expect(workflowText([])).toBe(`${HEAD}${TAIL}`);
  });

  it("passes the app's globs to paths-ignore verbatim, quoted", () => {
    expect(workflowText(["docs/**", "*.md", "!docs/keep.md"])).toBe(
      `${HEAD}    paths-ignore:
      - "docs/**"
      - "*.md"
      - "!docs/keep.md"
${TAIL}`,
    );
  });
});

describe("RIGGING_STAGE_ENV", () => {
  /** Its operators mean the same in JavaScript, and GitHub reads a missing secret as "". */
  const stageEnv = (
    branch: string,
    { RIGGING_STAGING = "", RIGGING_PRODUCTION = "" },
  ) => {
    const { expression = "" } =
      /RIGGING_STAGE_ENV: \$\{\{(?<expression>.+)\}\}/u.exec(workflowText([]))
        ?.groups ?? {};
    return String(
      runInNewContext(expression, {
        github: { ref_name: branch },
        secrets: { RIGGING_STAGING, RIGGING_PRODUCTION },
      }),
    );
  };

  it("is the branch's own secret", () => {
    const secrets = { RIGGING_STAGING: "s", RIGGING_PRODUCTION: "p" };
    expect(stageEnv("production", secrets)).toBe("p");
    expect(stageEnv("main", secrets)).toBe("s");
  });

  it("is empty when the branch's secret is missing, never the other stage's", () => {
    expect(stageEnv("production", { RIGGING_STAGING: "s" })).toBe("");
    expect(stageEnv("main", { RIGGING_PRODUCTION: "p" })).toBe("");
  });
});

describe("secretOf", () => {
  it("names each stage's repository secret as the workflow reads it", () => {
    expect([secretOf("staging"), secretOf("production")]).toStrictEqual([
      "RIGGING_STAGING",
      "RIGGING_PRODUCTION",
    ]);
  });
});
