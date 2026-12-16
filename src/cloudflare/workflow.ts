/**
 * The GitHub Actions workflow that deploys an app's {@link Deployed} stages: a push to a stage's
 * branch, or a dispatch on it, runs `rigging stage deploy` with that stage's repository secret.
 *
 * @module
 */
import type { Deployed } from "./stage.ts";

export const WORKFLOW = "rigging-deploy.yml";

export const WORKFLOW_PATH = `.github/workflows/${WORKFLOW}`;

/** The repository secret holding the stage's dotenv: its values and the Cloudflare credentials. */
export const secretOf = (stage: Deployed) =>
  `RIGGING_${stage.toUpperCase()}` as const;

/** The account-owned API token the stage deploys with, which the CI stack mints. */
export const deployTokenOf = (app: string, stage: Deployed) =>
  `rigging ${app} ${stage}`;

/** `pathsIgnore` is `paths-ignore`, in GitHub's glob syntax. */
export const workflowText = (pathsIgnore: readonly string[]) => `\
# Written by rigging stage workflow from package.json. Change rigging.deployPathsIgnore there and rerun it.
name: rigging deploy

on:
  push:
    branches: [main, production]
${pathsIgnore.length > 0 ? `    paths-ignore:\n${pathsIgnore.map((glob) => `      - ${JSON.stringify(glob)}\n`).join("")}` : ""}\
  workflow_dispatch:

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
          RIGGING_STAGE_ENV: \${{ github.ref_name == 'production' && secrets.${secretOf("production")} || secrets.${secretOf("staging")} }}
`;
