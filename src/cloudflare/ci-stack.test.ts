import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import { describe, expect, it } from "vite-plus/test";

import { app } from "#rigging/core/app.ts";

import ciStack, {
  DEPLOY_TOKEN_GRANTS,
  deployTokenPolicies,
  stageSecretDotenv,
} from "./ci-stack.ts";
import { parseDotenv } from "./dotenv.ts";

const groupOf = (id: string) =>
  Cloudflare.ApiToken.PERMISSION_GROUPS.find((group) => group.id === id);

describe("deployTokenPolicies", () => {
  const policies = Result.getOrThrow(deployTokenPolicies("account-1"));

  it("grants every group by its id in its own scope, the account groups on the account and the zone groups nested under it", () => {
    expect(
      policies.map(({ effect, resources, permissionGroups }) => ({
        effect,
        resources,
        groups: permissionGroups.map((group) => {
          const found =
            typeof group === "string" ? undefined : groupOf(group.id);
          return `${found?.name ?? "?"} (${found?.scopes.join(" ") ?? "?"})`;
        }),
      })),
    ).toStrictEqual(
      DEPLOY_TOKEN_GRANTS.map(({ scope, names }) => ({
        effect: "allow",
        resources: {
          "com.cloudflare.api.account.account-1":
            scope === "com.cloudflare.api.account"
              ? "*"
              : { "com.cloudflare.api.account.zone.*": "*" },
        },
        groups: names.map((name) => `${name} (${scope})`),
      })),
    );
  });

  it("holds no user-scope group or resource, which an account-owned token cannot", () => {
    expect(JSON.stringify(policies)).not.toContain("com.cloudflare.api.user");
    for (const { permissionGroups } of policies)
      for (const group of permissionGroups)
        expect(
          typeof group === "string" ? [] : groupOf(group.id)?.scopes,
        ).not.toContain("com.cloudflare.api.user");
  });

  it("takes the account-scoped Access: Apps and Policies Write, not the zone group of the same name", () => {
    const [account] = policies;
    expect(account?.permissionGroups).toContainEqual({
      id: "1e13c5124ca64b72b1969a67e8829049",
    });
    expect(account?.permissionGroups).not.toContainEqual({
      id: "959972745952452f8be2452be8cbb9f2",
    });
  });

  it("holds no group that manages tokens, which Cloudflare refuses on a token another token mints", () => {
    for (const { names } of DEPLOY_TOKEN_GRANTS)
      for (const name of names) expect(name).not.toMatch(/API Tokens/u);
  });
});

describe("stageSecretDotenv", () => {
  const base = {
    stageEnv: { ACCESS_TEAM_NAME: "team" },
    apiToken: "deploy-token",
    accountId: "account-1",
  };

  it("holds only the stage's values and the deploy credentials for an app that declares no S3 credentials", () => {
    expect(
      parseDotenv(
        Result.getOrThrow(stageSecretDotenv({ ...base, s3Credentials: [] })),
      ),
    ).toStrictEqual({
      ACCESS_TEAM_NAME: "team",
      CLOUDFLARE_API_TOKEN: "deploy-token",
      CLOUDFLARE_ACCOUNT_ID: "account-1",
    });
  });

  it("round-trips each minted S3 credential's JSON as its variable", () => {
    const json = JSON.stringify({
      endpoint: "https://account-1.r2.cloudflarestorage.com",
      bucketName: "app-staging-uploads",
      region: "auto",
      accessKeyId: "id",
      secretAccessKey: "secret",
    });
    expect(
      parseDotenv(
        Result.getOrThrow(
          stageSecretDotenv({ ...base, s3Credentials: [["UPLOAD_S3", json]] }),
        ),
      ),
    ).toStrictEqual({
      ACCESS_TEAM_NAME: "team",
      UPLOAD_S3: json,
      CLOUDFLARE_API_TOKEN: "deploy-token",
      CLOUDFLARE_ACCOUNT_ID: "account-1",
    });
  });
});

describe("the CI stack module", () => {
  it("loads as an Alchemy stack named for the app", () => {
    expect(Effect.isEffect(ciStack)).toBe(true);
    expect(ciStack.stackName).toBe(`${app().name}-ci`);
  });
});
