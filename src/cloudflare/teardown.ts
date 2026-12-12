/**
 * What `rigging stage destroy` tears down and what it finds left afterwards. Alchemy's state is
 * the inventory's authority: each row names one resource, and a resource's Cloudflare names come
 * from its row.
 *
 * @module
 */
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { type Deployed, workerNameOf } from "./stage.ts";

export type Resource =
  | {
      readonly _tag: "Worker";
      readonly fqn: string;
      readonly name: string;
      readonly domains: readonly string[];
    }
  | {
      readonly _tag: "Database";
      readonly fqn: string;
      readonly name: string;
      readonly id: string;
    }
  | { readonly _tag: "Other"; readonly fqn: string; readonly type: string };

const Hostnames = Schema.optional(Schema.Array(Schema.String));

const WorkerRow = Schema.Struct({
  resourceType: Schema.Literal("Cloudflare.Worker"),
  fqn: Schema.String,
  attr: Schema.Struct({
    workerName: Schema.String,
    domain: Schema.optional(
      Schema.NullOr(
        Schema.Struct({
          name: Schema.String,
          aliases: Hostnames,
          redirects: Hostnames,
        }),
      ),
    ),
  }),
});

const DatabaseRow = Schema.Struct({
  resourceType: Schema.Literal("Cloudflare.D1Database"),
  fqn: Schema.String,
  attr: Schema.Struct({
    databaseId: Schema.String,
    databaseName: Schema.String,
  }),
});

/** An Alchemy action's row has a `kind` and no `resourceType`. */
const OtherRow = Schema.Struct({
  fqn: Schema.String,
  resourceType: Schema.optional(Schema.String),
  kind: Schema.optional(Schema.String),
});

/**
 * One `alchemy state cat` row, decoded to its names only. The row holds decrypted secrets, which
 * the decode drops: Schema ignores the keys a struct does not declare.
 */
export const StateRow = Schema.Union([WorkerRow, DatabaseRow, OtherRow]);

export const resourceOf = (row: typeof StateRow.Type): Resource =>
  "attr" in row
    ? row.resourceType === "Cloudflare.Worker"
      ? {
          _tag: "Worker",
          fqn: row.fqn,
          name: row.attr.workerName,
          domains:
            row.attr.domain === undefined || row.attr.domain === null
              ? []
              : [
                  row.attr.domain.name,
                  ...(row.attr.domain.aliases ?? []),
                  ...(row.attr.domain.redirects ?? []),
                ],
        }
      : {
          _tag: "Database",
          fqn: row.fqn,
          name: row.attr.databaseName,
          id: row.attr.databaseId,
        }
    : {
        _tag: "Other",
        fqn: row.fqn,
        type:
          row.resourceType ??
          (row.kind === "action" ? "Alchemy.Action" : "unknown"),
      };

export interface Build {
  readonly build_uuid: string;
  readonly status: string;
}

/** The stage's Website Worker as Cloudflare holds it, apart from its state row. */
export interface Website {
  readonly name: string;
  readonly tag: string;
  readonly buildConfiguration: boolean;
  readonly latestBuild: Option.Option<Build>;
}

export interface Inventory {
  readonly stage: Deployed;
  readonly rows: readonly string[];
  readonly resources: readonly Resource[];
  /** The account's namespaces whose script is one of the inventory's Workers. */
  readonly durableObjectNamespaces: readonly string[];
  readonly website: Option.Option<Website>;
}

export interface DurableObjectNamespace {
  readonly name: string;
  readonly script: string | null;
}

export interface CustomDomain {
  readonly hostname: string;
  readonly service: string;
}

/** What Cloudflare and Alchemy's state hold after the destroy. */
export interface Observed {
  readonly rows: readonly string[];
  /** Which of {@link workerNamesOf} still exist. */
  readonly workers: readonly string[];
  /** Which of the inventory's databases' ids still exist. */
  readonly databases: readonly string[];
  readonly durableObjectNamespaces: readonly DurableObjectNamespace[];
  /** Whether the inventoried Website's tag still has a Builds configuration. */
  readonly buildConfiguration: boolean;
  readonly customDomains: readonly CustomDomain[];
}

export type Leftover =
  | { readonly _tag: "StateRow"; readonly path: string }
  | { readonly _tag: "Worker"; readonly name: string }
  | { readonly _tag: "Database"; readonly name: string; readonly id: string }
  | { readonly _tag: "DurableObjectNamespace"; readonly name: string }
  | { readonly _tag: "BuildConfiguration"; readonly tag: string }
  | { readonly _tag: "CustomDomain"; readonly hostname: string };

const workersOf = (resources: readonly Resource[]) =>
  resources.flatMap((resource) =>
    resource._tag === "Worker" ? [resource] : [],
  );

/** The Workers whose absence the audit checks: the state's, and the Website when it exists. */
export const workerNamesOf = (inventory: Inventory): readonly string[] => [
  ...new Set([
    ...workersOf(inventory.resources).map(({ name }) => name),
    ...Option.toArray(inventory.website).map(({ name }) => name),
  ]),
];

export const ownedBy =
  (workers: readonly string[]) =>
  ({ script }: DurableObjectNamespace) =>
    script !== null && workers.includes(script);

export const leftovers = (
  inventory: Inventory,
  observed: Observed,
): readonly Leftover[] => {
  const workers = workerNamesOf(inventory);
  const domains = new Set(
    workersOf(inventory.resources).flatMap(({ domains }) => domains),
  );
  return [
    ...observed.rows.map((path): Leftover => ({ _tag: "StateRow", path })),
    ...observed.workers
      .filter((name) => workers.includes(name))
      .map((name): Leftover => ({ _tag: "Worker", name })),
    ...inventory.resources.flatMap((resource): Leftover[] =>
      resource._tag === "Database" && observed.databases.includes(resource.id)
        ? [{ _tag: "Database", name: resource.name, id: resource.id }]
        : [],
    ),
    ...observed.durableObjectNamespaces
      .filter(ownedBy(workers))
      .map(({ name }): Leftover => ({ _tag: "DurableObjectNamespace", name })),
    ...(observed.buildConfiguration
      ? Option.toArray(inventory.website).map(({ tag }): Leftover => ({
          _tag: "BuildConfiguration",
          tag,
        }))
      : []),
    ...observed.customDomains
      .filter(
        ({ hostname, service }) =>
          domains.has(hostname) || workers.includes(service),
      )
      .map(({ hostname }): Leftover => ({ _tag: "CustomDomain", hostname })),
  ];
};

export const describeLeftover = Match.typeTags<Leftover, string>()({
  StateRow: ({ path }) => `state row ${path}`,
  Worker: ({ name }) => `Worker ${name}`,
  Database: ({ name, id }) => `D1 ${name} (${id})`,
  DurableObjectNamespace: ({ name }) => `Durable Object namespace ${name}`,
  BuildConfiguration: ({ tag }) => `Builds configuration on tag ${tag}`,
  CustomDomain: ({ hostname }) => `custom domain ${hostname}`,
});

const describeResource = Match.typeTags<Resource, string>()({
  Worker: ({ fqn, name, domains }) =>
    `${fqn}: Worker ${name}${domains.length > 0 ? `, on ${domains.join(", ")}` : ""}`,
  Database: ({ fqn, name }) => `${fqn}: D1 ${name}`,
  Other: ({ fqn, type }) => `${fqn}: ${type}, state only`,
});

const list = (items: readonly string[]) =>
  items.length === 0
    ? "  (none)"
    : items.map((item) => `  - ${item}`).join("\n");

/** Names only: no value from a state row reaches the output. */
export const describeInventory = (inventory: Inventory): string =>
  [
    `${inventory.stage}: Alchemy state rows`,
    list(inventory.rows),
    `${inventory.stage}: resources`,
    list([
      ...inventory.resources.map(describeResource),
      ...inventory.durableObjectNamespaces.map(
        (name) => `Durable Object namespace ${name}`,
      ),
      ...Option.toArray(inventory.website).flatMap((website) => [
        website.buildConfiguration
          ? `Builds configuration on ${website.name}, tag ${website.tag}`
          : `no Builds configuration on ${website.name}, tag ${website.tag}`,
        ...Option.toArray(website.latestBuild).map(
          ({ build_uuid, status }) => `latest build ${build_uuid}, ${status}`,
        ),
      ]),
    ]),
  ].join("\n");

/** The latest build of the Website while it has not stopped: a destroy under it would race its deploy. */
export const runningBuild = (inventory: Inventory): Option.Option<Build> =>
  Option.flatMap(inventory.website, ({ latestBuild }) =>
    Option.filter(latestBuild, ({ status }) => status !== "stopped"),
  );

export const deletesBuildConfiguration = (inventory: Inventory) =>
  Option.exists(
    inventory.website,
    ({ buildConfiguration }) => buildConfiguration,
  );

export const destroySteps = (inventory: Inventory): readonly string[] => [
  ...Option.toArray(
    Option.filter(
      inventory.website,
      ({ buildConfiguration }) => buildConfiguration,
    ),
  ).map(
    ({ name, tag }) => `delete the Builds configuration on ${name}, tag ${tag}`,
  ),
  ...(inventory.rows.length > 0
    ? [
        `alchemy destroy --stage ${inventory.stage}, which deletes the ${String(inventory.resources.length)} resources above and their ${String(inventory.rows.length)} state rows`,
      ]
    : []),
  "check that no state row, Worker, D1, Durable Object namespace, Builds configuration or custom domain above is left",
];

/** Why `confirm` does not confirm destroying `stage` of `app`, or `None`. */
export const confirmationRefusal = (
  app: string,
  stage: Deployed,
  confirm: string,
): Option.Option<string> => {
  const website = workerNameOf(app, stage, "website");
  return confirm === website
    ? Option.none()
    : Option.some(
        `--confirm must name ${stage}'s Website Worker, ${website}, to destroy ${app}'s ${stage} and its data`,
      );
};
