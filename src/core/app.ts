/**
 * The app rigging acts on: the nearest directory at or above `directory` that holds a
 * `package.json`, never above the repository's top level (the first directory holding a `.git`
 * entry, a directory in a checkout and a file in a worktree). rigging never locates the app from where
 * rigging itself sits: installed as a package it lives under `node_modules`, and a linked copy sits wherever its repository is.
 *
 * @module
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import * as Schema from "effect/Schema";

export interface App {
  /** The directory holding the app's `package.json`: where rigging runs commands and finds `.alchemy/` and `.env.<stage>`. */
  readonly root: string;
  /** `package.json`'s `name`: the app's Alchemy stack and the prefix of its deployed Workers. */
  readonly name: string;
  /**
   * `package.json`'s `rigging.deployPathsIgnore`, default `[]`: GitHub Actions `paths-ignore`
   * globs for the deploy workflow. A push that changes only files these match does not deploy.
   */
  readonly deployPathsIgnore: readonly string[];
  /**
   * `package.json`'s `rigging.s3Credentials`, default `{}`: per variable, the R2 bucket of each
   * deployed stage, in the default jurisdiction, and the access to its objects. `rigging stage up` mints a token for each one
   * the stage has a bucket for and puts its S3 credentials in the stage's repository secret.
   */
  readonly s3Credentials: Readonly<Record<string, S3Credential>>;
}

/** The object access an S3 credential grants on its bucket, in Alchemy's `S3CredentialsAccess` terms. */
const S3CredentialAccess = Schema.Literals(["read", "write", "read-write"]);

/** @see https://developers.cloudflare.com/r2/buckets/create-buckets/#bucket-level-operations */
const BucketName = Schema.String.check(
  Schema.isPattern(/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/u),
);

const S3Credential = Schema.Struct({
  access: S3CredentialAccess,
  buckets: Schema.Struct({
    staging: Schema.optionalKey(BucketName),
    production: Schema.optionalKey(BucketName),
  }),
});
export type S3Credential = typeof S3Credential.Type;

const S3_CREDENTIAL_NAME = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*$/u;

const RESERVED_PREFIX = /^(?:CLOUDFLARE|RIGGING|DEVKIT)_/u;

const S3Credentials = Schema.Record(Schema.String, S3Credential).check(
  Schema.makeFilter((credentials) => {
    const invalid = Object.keys(credentials).filter(
      (name) => !S3_CREDENTIAL_NAME.test(name) || RESERVED_PREFIX.test(name),
    );
    return (
      invalid.length === 0 ||
      `rigging.s3Credentials names ${invalid.join(", ")}: a name is UPPER_SNAKE and starts with none of CLOUDFLARE_, RIGGING_ and DEVKIT_`
    );
  }),
);

export class NoAppError extends Schema.TaggedError<NoAppError>()("NoAppError", {
  directory: Schema.String,
}) {
  override get message() {
    return `no package.json at or above ${this.directory} inside its repository: run this from the app's directory`;
  }
}

const decodeManifest = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      name: Schema.String,
      rigging: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
    }),
  ),
);

const decodeRigging = Schema.decodeUnknownSync(
  Schema.Struct({
    deployPathsIgnore: Schema.optionalKey(Schema.Array(Schema.String)),
    refs: Schema.optionalKey(Schema.Unknown),
    s3Credentials: Schema.optionalKey(S3Credentials),
  }).annotate({
    messageUnexpectedKey:
      "package.json's rigging holds a key rigging does not read",
  }),
  { onExcessProperty: "error" },
);

/**
 * The app `directory` belongs to, by default the working directory's. Synchronous, because the
 * Vite and Playwright configs call rigging at load. It reads one `package.json` and stats at most
 * a few directories, so callers call it where they need it instead of caching it.
 *
 * Callers that know the app's directory pass it: a config passes `import.meta.dirname` and the
 * Vitest `globalSetup` passes `project.config.root`, so a monorepo root that loads an app's
 * config still resolves that app. CLIs and scripts take the default, since rigging server, `vp run` and
 * `vp -C <app>` all start them in the app's directory.
 *
 * @throws {NoAppError} outside any app
 * @throws a `SchemaError` when `package.json` holds an invalid `rigging` field
 */
export const app = (directory: string = process.cwd()): App => {
  const root = appRoot(directory);
  if (root === undefined) throw new NoAppError({ directory });
  const manifest = decodeManifest(
    readFileSync(path.join(root, "package.json"), "utf8"),
  );
  const { deployPathsIgnore = [], s3Credentials = {} } = decodeRigging(
    manifest.rigging ?? {},
  );
  return { root, name: manifest.name, deployPathsIgnore, s3Credentials };
};

/**
 * The directory of the nearest `package.json` at or above `directory`, never above the
 * repository's top level, or `undefined` outside any app. {@link app} reads the manifest found there.
 */
export const appRoot = (directory: string): string | undefined => {
  let candidate = path.resolve(directory);
  for (;;) {
    if (existsSync(path.join(candidate, "package.json"))) return candidate;
    const parent = path.dirname(candidate);
    if (existsSync(path.join(candidate, ".git")) || parent === candidate)
      return undefined;
    candidate = parent;
  }
};
