import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  confirmationRefusal,
  describeInventory,
  destroySteps,
  type Inventory,
  leftovers,
  type Observed,
  resourceOf,
  runningBuild,
  StateRow,
} from "./teardown.ts";

const decodeRow = (row: unknown) =>
  resourceOf(
    Schema.decodeUnknownSync(Schema.fromJsonString(StateRow))(
      JSON.stringify(row),
    ),
  );

const SECRET = "sk_live_never_printed";

describe("StateRow", () => {
  it("decodes a Worker's name and every hostname of its domain", () => {
    expect(
      decodeRow({
        status: "updated",
        fqn: "Website",
        resourceType: "Cloudflare.Worker",
        props: { env: { STRIPE_SECRET_KEY: SECRET } },
        attr: {
          workerName: "baton-website-production",
          domain: {
            name: "a.example.com",
            aliases: ["b.example.com"],
            redirects: ["c.example.com"],
          },
          durableObjectNamespaces: {},
        },
      }),
    ).toStrictEqual({
      _tag: "Worker",
      fqn: "Website",
      name: "baton-website-production",
      domains: ["a.example.com", "b.example.com", "c.example.com"],
    });
  });

  it("decodes a Worker without a domain, a D1, a random and an action", () => {
    expect(
      decodeRow({
        fqn: "Backend",
        resourceType: "Cloudflare.Worker",
        attr: {
          workerName: "baton-backend-production",
          durableObjectNamespaces: { ShopActor: "id" },
        },
      }),
    ).toStrictEqual({
      _tag: "Worker",
      fqn: "Backend",
      name: "baton-backend-production",
      domains: [],
    });
    expect(
      decodeRow({
        fqn: "Database",
        resourceType: "Cloudflare.D1Database",
        attr: {
          databaseId: "db-1",
          databaseName: "baton-Database-production-x",
        },
      }),
    ).toStrictEqual({
      _tag: "Database",
      fqn: "Database",
      name: "baton-Database-production-x",
      id: "db-1",
    });
    const random = decodeRow({
      fqn: "AuthSecret",
      resourceType: "Alchemy.Random",
      attr: { text: SECRET },
    });
    expect(random).toStrictEqual({
      _tag: "Other",
      fqn: "AuthSecret",
      type: "Alchemy.Random",
    });
    expect(JSON.stringify(random)).not.toContain(SECRET);
    expect(
      decodeRow({
        kind: "action",
        fqn: "Seed",
        actionType: "Seed",
        input: { password: SECRET },
      }),
    ).toStrictEqual({
      _tag: "Other",
      fqn: "Seed",
      type: "Alchemy.Action",
    });
  });
});

const inventory: Inventory = {
  stage: "production",
  rows: [
    "baton/production/Website",
    "baton/production/Backend",
    "baton/production/Database",
    "baton/production/output",
  ],
  resources: [
    {
      _tag: "Worker",
      fqn: "Website",
      name: "baton-website-production",
      domains: ["baton.example.com"],
    },
    {
      _tag: "Worker",
      fqn: "Backend",
      name: "baton-backend-production",
      domains: [],
    },
    {
      _tag: "Database",
      fqn: "Database",
      name: "baton-Database-production-x",
      id: "db-1",
    },
  ],
  durableObjectNamespaces: ["baton-backend-production_ShopActor"],
  website: Option.some({
    name: "baton-website-production",
    tag: "tag-1",
    buildConfiguration: true,
    latestBuild: Option.some({ build_uuid: "b1", status: "stopped" }),
  }),
};

const nothing: Observed = {
  rows: [],
  workers: [],
  databases: [],
  durableObjectNamespaces: [],
  buildConfiguration: false,
  customDomains: [],
};

describe("leftovers", () => {
  it("is empty when nothing is left, and ignores what belongs to another stage or app", () => {
    expect(leftovers(inventory, nothing)).toStrictEqual([]);
    expect(
      leftovers(inventory, {
        ...nothing,
        workers: ["baton-website-staging"],
        databases: ["db-2"],
        durableObjectNamespaces: [
          {
            name: "baton-backend-staging_ShopActor",
            script: "baton-backend-staging",
          },
          { name: "orphan", script: null },
        ],
        customDomains: [
          { hostname: "bang.example.com", service: "bang-website-production" },
        ],
      }),
    ).toStrictEqual([]);
  });

  it("names a state row left", () => {
    expect(
      leftovers(inventory, { ...nothing, rows: ["baton/production/Database"] }),
    ).toStrictEqual([{ _tag: "StateRow", path: "baton/production/Database" }]);
  });

  it("names a Worker left", () => {
    expect(
      leftovers(inventory, {
        ...nothing,
        workers: ["baton-backend-production"],
      }),
    ).toStrictEqual([{ _tag: "Worker", name: "baton-backend-production" }]);
  });

  it("names a D1 left by its id", () => {
    expect(
      leftovers(inventory, { ...nothing, databases: ["db-1"] }),
    ).toStrictEqual([
      { _tag: "Database", name: "baton-Database-production-x", id: "db-1" },
    ]);
  });

  it("names a Durable Object namespace whose script is an inventoried Worker", () => {
    expect(
      leftovers(inventory, {
        ...nothing,
        durableObjectNamespaces: [
          {
            name: "baton-backend-production_ShopActor",
            script: "baton-backend-production",
          },
        ],
      }),
    ).toStrictEqual([
      {
        _tag: "DurableObjectNamespace",
        name: "baton-backend-production_ShopActor",
      },
    ]);
  });

  it("names the Builds configuration left on the Website's tag", () => {
    expect(
      leftovers(inventory, { ...nothing, buildConfiguration: true }),
    ).toStrictEqual([{ _tag: "BuildConfiguration", tag: "tag-1" }]);
  });

  it("names a custom domain by hostname or by the Worker it serves", () => {
    expect(
      leftovers(inventory, {
        ...nothing,
        customDomains: [
          { hostname: "baton.example.com", service: "other" },
          { hostname: "old.example.com", service: "baton-website-production" },
        ],
      }),
    ).toStrictEqual([
      { _tag: "CustomDomain", hostname: "baton.example.com" },
      { _tag: "CustomDomain", hostname: "old.example.com" },
    ]);
  });
});

describe("runningBuild", () => {
  it("is the Website's latest build until it stops", () => {
    expect(runningBuild(inventory)).toStrictEqual(Option.none());
    const running = { build_uuid: "b2", status: "running" };
    expect(
      runningBuild({
        ...inventory,
        website: Option.map(inventory.website, (website) => ({
          ...website,
          latestBuild: Option.some(running),
        })),
      }),
    ).toStrictEqual(Option.some(running));
  });
});

describe("destroySteps", () => {
  it("deletes the Builds configuration and destroys the state's resources, then checks", () => {
    expect(destroySteps(inventory)).toHaveLength(3);
  });

  it("only checks once the stage is gone, so a rerun converges", () => {
    expect(
      destroySteps({
        ...inventory,
        rows: [],
        resources: [],
        durableObjectNamespaces: [],
        website: Option.none(),
      }),
    ).toStrictEqual([
      "check that no state row, Worker, D1, Durable Object namespace, Builds configuration or custom domain above is left",
    ]);
  });
});

describe("describeInventory", () => {
  it("lists every row and resource by name", () => {
    const text = describeInventory(inventory);
    for (const name of [
      ...inventory.rows,
      "baton-Database-production-x",
      "baton.example.com",
      "baton-backend-production_ShopActor",
      "tag-1",
    ])
      expect(text).toContain(name);
  });
});

describe("confirmationRefusal", () => {
  it("accepts only the stage's Website Worker name", () => {
    expect(
      confirmationRefusal("baton", "production", "baton-website-production"),
    ).toStrictEqual(Option.none());
    expect(
      Option.getOrThrow(
        confirmationRefusal("baton", "production", "production"),
      ),
    ).toContain(
      "--confirm must name production's Website Worker, baton-website-production",
    );
  });

  it("refuses another stage's or another app's Website", () => {
    for (const confirm of ["baton-website-staging", "bang-website-production"])
      expect(
        Option.isSome(confirmationRefusal("baton", "production", confirm)),
      ).toBe(true);
  });
});
