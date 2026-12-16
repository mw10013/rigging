import * as Cloudflare from "@alchemy.run/cloudflare";
import { sha256 } from "alchemy/Util/sha256";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vite-plus/test";

import {
  s3CredentialPolicies,
  s3CredentialsValue,
  s3CredentialTokenOf,
  stageS3Credentials,
} from "./s3-credentials.ts";

const CREDENTIALS = {
  UPLOAD_PROBE_S3: {
    access: "write",
    buckets: { staging: "biz-staging-upload-probe" },
  },
  ARCHIVE_S3: {
    access: "read-write",
    buckets: { staging: "biz-archive-staging", production: "biz-archive" },
  },
} as const;

describe("stageS3Credentials", () => {
  it("is each variable with a bucket on the stage, and nothing for one without", () => {
    expect(stageS3Credentials(CREDENTIALS, "staging")).toStrictEqual([
      {
        variable: "UPLOAD_PROBE_S3",
        bucketName: "biz-staging-upload-probe",
        access: "write",
      },
      {
        variable: "ARCHIVE_S3",
        bucketName: "biz-archive-staging",
        access: "read-write",
      },
    ]);
    expect(stageS3Credentials(CREDENTIALS, "production")).toStrictEqual([
      {
        variable: "ARCHIVE_S3",
        bucketName: "biz-archive",
        access: "read-write",
      },
    ]);
    expect(stageS3Credentials({}, "staging")).toStrictEqual([]);
  });
});

describe("s3CredentialTokenOf", () => {
  it("names the token after the stage's deploy token and the variable", () => {
    expect(s3CredentialTokenOf("biz", "staging", "UPLOAD_PROBE_S3")).toBe(
      "rigging biz staging UPLOAD_PROBE_S3",
    );
  });
});

describe("s3CredentialPolicies", () => {
  const groupNames = (
    policies: readonly Cloudflare.ApiToken.Policy[],
  ): readonly string[] =>
    policies.flatMap(({ permissionGroups }) =>
      permissionGroups.map((group) =>
        typeof group === "string" ? group : group.id,
      ),
    );

  it("allows only the access asked for, on the one bucket's objects in the default jurisdiction", () => {
    for (const [access, groups] of [
      ["read", ["Workers R2 Storage Bucket Item Read"]],
      ["write", ["Workers R2 Storage Bucket Item Write"]],
      [
        "read-write",
        [
          "Workers R2 Storage Bucket Item Read",
          "Workers R2 Storage Bucket Item Write",
        ],
      ],
    ] as const) {
      const policies = s3CredentialPolicies("account-1", {
        variable: "UPLOAD_PROBE_S3",
        bucketName: "biz-staging-upload-probe",
        access,
      });
      expect(
        policies.map(({ effect, resources }) => ({ effect, resources })),
      ).toStrictEqual([
        {
          effect: "allow",
          resources: {
            "com.cloudflare.edge.r2.bucket.account-1_default_biz-staging-upload-probe":
              "*",
          },
        },
      ]);
      expect(groupNames(policies)).toStrictEqual(groups);
    }
  });

  it("names only groups Alchemy's catalog holds, none of which manages tokens", () => {
    const names = groupNames(
      s3CredentialPolicies("account-1", {
        variable: "ARCHIVE_S3",
        bucketName: "biz-archive",
        access: "read-write",
      }),
    );
    for (const name of names) {
      expect(
        Cloudflare.ApiToken.PERMISSION_GROUPS.some(
          (group) => group.name === name,
        ),
      ).toBe(true);
      expect(name).not.toMatch(/API Tokens/u);
    }
  });
});

describe("s3CredentialsValue", () => {
  it("is the JSON Alchemy binds: the account's endpoint, the bucket, the token id as access key and the SHA-256 of its value as secret", async () => {
    expect(
      JSON.parse(
        s3CredentialsValue("account-1", "biz-staging-upload-probe", {
          id: "token-id",
          value: "token-value",
        }),
      ),
    ).toStrictEqual({
      endpoint: "https://account-1.r2.cloudflarestorage.com",
      bucketName: "biz-staging-upload-probe",
      region: "auto",
      accessKeyId: "token-id",
      secretAccessKey: await Effect.runPromise(sha256("token-value")),
    });
  });

  it("never holds the token's value", () => {
    expect(
      s3CredentialsValue("account-1", "bucket", {
        id: "token-id",
        value: "token-value",
      }),
    ).not.toContain("token-value");
  });
});
