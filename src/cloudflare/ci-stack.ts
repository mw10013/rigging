/**
 * The Alchemy stack that lets GitHub Actions deploy a {@link Deployed} stage of the app in the
 * working directory. `rigging stage up` deploys it with `alchemy deploy --config`, as the stack
 * `<app>-ci`, so an app holds no stack file for it. Per stage it holds:
 *
 * - an account-owned API token, `rigging <app> <stage>`, with {@link DEPLOY_TOKEN_GRANTS};
 * - for each of the app's `rigging.s3Credentials` with a bucket on the stage, an account-owned API
 *   token, `rigging <app> <stage> <VARIABLE>`, that holds only that bucket's object permissions;
 * - the repository secret {@link secretOf}, the dotenv `rigging stage deploy` reads: the stage's
 *   values from `RIGGING_STAGE_ENV` with `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID` and each
 *   S3 credential's JSON.
 *
 * None is retained, so destroying the stage revokes the tokens and deletes the secret.
 * `RIGGING_CI_REPO` names the repository as `owner/name`.
 *
 * @module
 */
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as GitHub from "@alchemy.run/github";
import * as Alchemy from "alchemy";
import * as Output from "alchemy/Output";
import * as Array from "effect/Array";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { app } from "#rigging/core/app.ts";

import {
  deployedSecrets,
  stageProviders,
  stageState,
} from "./deployed-stack.ts";
import { parseDotenv, serializeDotenv } from "./dotenv.ts";
import {
  s3CredentialPolicies,
  s3CredentialsValue,
  s3CredentialTokenOf,
  stageS3Credentials,
} from "./s3-credentials.ts";
import { Deployed } from "./stage.ts";
import { deployTokenOf, secretOf } from "./workflow.ts";

const ACCOUNT = "com.cloudflare.api.account";

const ZONE = "com.cloudflare.api.account.zone";

/** What a deploy of an app stack needs. An account-owned token holds no user-scope group. */
export const DEPLOY_TOKEN_GRANTS = [
  {
    scope: ACCOUNT,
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
    scope: ZONE,
    names: ["Workers Routes Write", "SSL and Certificates Write"],
  },
] as const;

/**
 * {@link DEPLOY_TOKEN_GRANTS} as the token's policies, or the groups Alchemy's catalog lacks. Each
 * name resolves within its scope, since Cloudflare reuses a name across scopes. An account-owned
 * token takes its zone groups nested under the account.
 */
export const deployTokenPolicies = (
  accountId: string,
): Result.Result<Cloudflare.ApiToken.Policy[], readonly string[]> => {
  const account = `${ACCOUNT}.${accountId}`;
  const grants = DEPLOY_TOKEN_GRANTS.map(({ scope, names }) => ({
    scope,
    groups: names.map((name) =>
      Result.fromOption(
        Array.findFirst(
          Cloudflare.ApiToken.PERMISSION_GROUPS,
          (group: Cloudflare.ApiToken.PermissionGroup) =>
            group.name === name && group.scopes.includes(scope),
        ),
        () => `${name} (${scope})`,
      ),
    ),
  }));
  const missing = grants.flatMap(({ groups }) => Array.getFailures(groups));
  if (missing.length > 0) return Result.fail(missing);
  return Result.succeed(
    grants.map(({ scope, groups }) => ({
      effect: "allow",
      permissionGroups: Array.getSuccesses(groups).map(({ id }) => ({ id })),
      resources: {
        [account]: scope === ACCOUNT ? "*" : { [`${ZONE}.*`]: "*" },
      },
    })),
  );
};

/**
 * The stage secret's dotenv: the stage's values, each S3 credential the CI stack minted as its
 * variable, and the deploy token with its account. `rigging stage deploy` reads it back.
 */
export const stageSecretDotenv = ({
  stageEnv,
  s3Credentials,
  apiToken,
  accountId,
}: {
  readonly stageEnv: Record<string, string>;
  readonly s3Credentials: readonly (readonly [string, string])[];
  readonly apiToken: string;
  readonly accountId: string;
}) =>
  serializeDotenv({
    ...stageEnv,
    ...Object.fromEntries(s3Credentials),
    CLOUDFLARE_API_TOKEN: apiToken,
    CLOUDFLARE_ACCOUNT_ID: accountId,
  });

const REPOSITORY = /^(?<owner>[^/\s]+)\/(?<name>[^/\s]+)$/u;

export default Alchemy.Stack(
  `${app().name}-ci`,
  {
    providers: Layer.mergeAll(stageProviders, GitHub.providers()),
    state: stageState,
    secrets: deployedSecrets,
  },
  Effect.gen(function* () {
    const stage = yield* Schema.decodeUnknownEffect(Deployed)(
      yield* Alchemy.Stage,
    );
    const repo = yield* Config.String("RIGGING_CI_REPO");
    const { owner, name } = REPOSITORY.exec(repo)?.groups ?? {};
    if (owner === undefined || name === undefined)
      return yield* Effect.die(`RIGGING_CI_REPO is ${repo}, not owner/name`);
    const stageEnv = parseDotenv(
      Redacted.value(yield* Config.Redacted("RIGGING_STAGE_ENV")),
    );
    const { accountId } = yield* yield* Cloudflare.CloudflareEnvironment;
    const token = yield* Cloudflare.ApiToken.AccountApiToken("DeployToken", {
      name: deployTokenOf(app().name, stage),
      accountId,
      policies: yield* Effect.fromResult(deployTokenPolicies(accountId)),
    });
    const credentials = yield* Effect.forEach(
      stageS3Credentials(app().s3Credentials, stage),
      (credential) =>
        Cloudflare.ApiToken.AccountApiToken(
          `S3Credentials_${credential.variable}`,
          {
            name: s3CredentialTokenOf(app().name, stage, credential.variable),
            accountId,
            policies: s3CredentialPolicies(accountId, credential),
          },
        ).pipe(
          Effect.map((credentialToken) =>
            Output.all(credentialToken.tokenId, credentialToken.value).pipe(
              Output.map(([id, value]): readonly [string, string] => [
                credential.variable,
                s3CredentialsValue(accountId, credential.bucketName, {
                  id,
                  value: Redacted.value(value),
                }),
              ]),
            ),
          ),
        ),
    );
    yield* GitHub.Secret("StageSecret", {
      owner,
      repository: name,
      name: secretOf(stage),
      value: Output.all(token.value, Output.all(...credentials)).pipe(
        Output.map(([value, s3Credentials]) =>
          Redacted.make(
            Result.getOrThrowWith(
              stageSecretDotenv({
                stageEnv,
                s3Credentials,
                apiToken: Redacted.value(value),
                accountId,
              }),
              (names) => new Error(`no dotenv can hold ${names.join(", ")}`),
            ),
          ),
        ),
      ),
    });
    return { tokenId: token.tokenId, secret: secretOf(stage) };
  }).pipe(Effect.orDie),
);
