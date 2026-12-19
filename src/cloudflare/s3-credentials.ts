/**
 * Mints S3 credentials from the grants an app declares in `package.json`'s `rigging.s3Grants`. For
 * each variable with a bucket on a {@link Deployed} stage, the CI stack mints an account-owned API token
 * that holds only that bucket's object permissions, and the stage's repository secret holds the
 * variable as the JSON of Alchemy's {@link S3CredentialsValue}. R2 derives S3 credentials from any
 * API token: the access key id is the token's id and the secret access key the SHA-256 of its value.
 *
 * @see `bindS3Credentials` in Alchemy's `packages/cloudflare/src/R2/S3CredentialsBinding.ts`
 * @module
 */
import { createHash } from "node:crypto";

import type * as Cloudflare from "@alchemy.run/cloudflare";
import type { S3CredentialsValue } from "@alchemy.run/cloudflare/R2/S3Credentials";
import {
  liveEndpoint,
  s3CredentialsPolicy,
} from "@alchemy.run/cloudflare/R2/S3CredentialsBinding";
import * as Record from "effect/Record";

import type { App, S3Grant } from "#rigging/core/app.ts";

import type { Deployed } from "./stage.ts";
import { deployTokenOf } from "./workflow.ts";

export interface StageS3Grant {
  readonly variable: string;
  readonly bucketName: string;
  readonly access: S3Grant["access"];
}

export const stageS3Grants = (
  grants: App["s3Grants"],
  stage: Deployed,
): readonly StageS3Grant[] =>
  Record.toEntries(grants).flatMap(([variable, { access, buckets }]) => {
    const bucketName = buckets[stage];
    return bucketName === undefined ? [] : [{ variable, bucketName, access }];
  });

/** The token's name, after the stage's deploy token: `rigging <app> <stage> <VARIABLE>`. */
export const s3CredentialTokenOf = (
  app: string,
  stage: Deployed,
  variable: string,
) => `${deployTokenOf(app, stage)} ${variable}`;

/** Alchemy's policy for `access` to the objects of one bucket in the default jurisdiction. */
export const s3GrantPolicies = (
  accountId: string,
  { bucketName, access }: StageS3Grant,
): Cloudflare.ApiToken.Policy[] => [
  s3CredentialsPolicy(accountId, bucketName, "default", access),
];

/** The variable's value: the JSON Alchemy binds for `Cloudflare.R2.S3Credentials`. */
export const s3CredentialsValue = (
  accountId: string,
  bucketName: string,
  token: { readonly id: string; readonly value: string },
): string =>
  JSON.stringify({
    endpoint: liveEndpoint(accountId, "default"),
    bucketName,
    region: "auto",
    accessKeyId: token.id,
    secretAccessKey: createHash("sha256").update(token.value).digest("hex"),
  } satisfies S3CredentialsValue);
