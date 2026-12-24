import { describe, expect, it } from "@effect/vitest";
import * as Option from "effect/Option";

import * as Refs from "./refs.ts";
import { Repo } from "./source.ts";

const context: Refs.Context = {
  project: Option.some({
    direct: new Map([
      ["effect", { name: "effect", version: "4.2.1" }],
      ["vitest", { name: "vitest", version: "5.1.2" }],
    ]),
    installs: new Map([
      ["effect", [{ version: "4.2.1", dependents: ["."] }]],
      ["vitest", [{ version: "5.1.2", dependents: ["."] }]],
      ["@effect/platform-node", [{ version: "4.2.1", dependents: ["."] }]],
      [
        "@effect/platform",
        [
          { version: "0.90.0", dependents: ["@a/b"] },
          { version: "0.91.0", dependents: ["@c/d"] },
        ],
      ],
      ["@scope-a/tool", [{ version: "1.0.0", dependents: ["x"] }]],
    ]),
  }),
  npmGlobals: [
    { name: "vitest", version: "4.0.0" },
    { name: "cf", version: "1.0.0" },
    { name: "@scope-b/tool", version: "2.0.0" },
  ],
  bundles: new Map(),
  projectRefs: new Map(),
  cachedRepos: [],
};

const MAIL = Repo.make("Infomaniak/mcp-server-mail");

const declaring = (projectRefs: Refs.Context["projectRefs"]): Refs.Context => ({
  ...context,
  projectRefs,
});

const core = { name: "@voidzero-dev/vite-plus-core", version: "8.4.2000" };

const bundling = (
  bundles: Refs.Context["bundles"],
  direct: readonly (readonly [
    string,
    { name: string; version: string },
  ])[] = [],
): Refs.Context => ({
  project: Option.some({
    direct: new Map([
      ["vite", core],
      ["vite-plus", { name: "vite-plus", version: "1.10.0" }],
      ...direct,
    ]),
    installs: new Map([
      [core.name, [{ version: core.version, dependents: ["."] }]],
      ["vite-plus", [{ version: "1.10.0", dependents: ["."] }]],
      ["rolldown", [{ version: "1.2.16", dependents: ["alchemy"] }]],
    ]),
  }),
  npmGlobals: [],
  bundles,
  projectRefs: new Map(),
  cachedRepos: [],
});

const CORE_BUNDLES = new Map([
  [
    "vite",
    new Map([
      ["vite", "8.4.2"],
      ["rolldown", "1.4.0"],
      ["tsdown", "0.23.9"],
    ]),
  ],
]);

describe("resolve", () => {
  it("prefers the project's lock over a global install of the same name", () => {
    expect(Refs.resolve(context, "vitest")).toMatchObject({
      _tag: "Found",
      ref: {
        _tag: "Lock",
        package: { name: "vitest", version: "5.1.2" },
      },
    });
  });

  it("finds a global from the table and from vp's npm installs", () => {
    expect(Refs.resolve(context, "t3code")).toMatchObject({
      _tag: "Found",
      ref: { _tag: "Command", command: ["t3", "--version"] },
    });
    expect(Refs.resolve(context, "cf")).toMatchObject({
      _tag: "Found",
      ref: { _tag: "NpmGlobal", package: { name: "cf", version: "1.0.0" } },
    });
  });

  it("resolves a name after the slash when one scoped package has it", () => {
    expect(Refs.resolve(context, "platform-node")).toMatchObject({
      _tag: "Found",
      ref: {
        _tag: "Lock",
        package: { name: "@effect/platform-node", version: "4.2.1" },
      },
    });
  });

  it("lists every candidate when the name after the slash is shared", () => {
    expect(Refs.resolve(context, "tool")).toEqual({
      _tag: "Ambiguous",
      name: "tool",
      candidates: [
        { name: "@scope-a/tool", version: "1.0.0", dependents: ["x"] },
        { name: "@scope-b/tool", version: "2.0.0", dependents: ["global npm"] },
      ],
    });
  });

  it("lists every version of a package the project does not depend on directly", () => {
    expect(Refs.resolve(context, "@effect/platform")).toMatchObject({
      _tag: "Ambiguous",
      candidates: [{ version: "0.90.0" }, { version: "0.91.0" }],
    });
  });

  it("names the direct dependencies and globals when nothing matches", () => {
    expect(Refs.resolve(context, "nope")).toEqual({
      _tag: "Missing",
      name: "nope",
      available: ["@scope-b/tool", "blood", "cf", "effect", "t3code", "vitest"],
    });
  });

  it("resolves a ref the project's package.json declares to its repository at the tag", () => {
    expect(
      Refs.resolve(
        declaring(new Map([["mcp-server-mail", { repo: MAIL, tag: "2.4.0" }]])),
        "mcp-server-mail",
      ),
    ).toEqual({
      _tag: "Found",
      ref: { _tag: "Tag", name: "mcp-server-mail", repo: MAIL, tag: "2.4.0" },
      others: [],
    });
  });

  it("prefers the project's ref over a global of the same name", () => {
    const fork = Repo.make("me/t3code-fork");
    expect(
      Refs.resolve(
        declaring(new Map([["t3code", { repo: fork, tag: "v1" }]])),
        "t3code",
      ),
    ).toMatchObject({
      _tag: "Found",
      ref: { _tag: "Tag", repo: fork, tag: "v1" },
    });
  });

  it("names the project's refs among the available ones", () => {
    const resolution = Refs.resolve(
      declaring(new Map([["mcp-server-mail", { repo: MAIL, tag: "2.4.0" }]])),
      "nope",
    );
    expect(resolution._tag === "Missing" && resolution.available).toContain(
      "mcp-server-mail",
    );
  });

  it("resolves an alias to the version its real package bundles under that name", () => {
    expect(Refs.resolve(bundling(CORE_BUNDLES), "vite")).toEqual({
      _tag: "Found",
      ref: {
        _tag: "Bundled",
        package: { name: "vite", version: "8.4.2" },
        bundler: core,
      },
      others: [],
    });
  });

  it("resolves an alias to its real package when it bundles nothing by that name", () => {
    expect(Refs.resolve(bundling(new Map()), "vite")).toMatchObject({
      _tag: "Found",
      ref: { _tag: "Lock", name: "vite", package: core },
    });
  });

  it("keeps a package that is not an alias on its own lock version", () => {
    expect(Refs.resolve(bundling(CORE_BUNDLES), "vite-plus")).toMatchObject({
      _tag: "Found",
      ref: {
        _tag: "Lock",
        package: { name: "vite-plus", version: "1.10.0" },
      },
    });
  });

  it("prefers a version a direct dependency bundles over a transitive install", () => {
    expect(Refs.resolve(bundling(CORE_BUNDLES), "rolldown")).toMatchObject({
      _tag: "Found",
      ref: { _tag: "Bundled", package: { name: "rolldown", version: "1.4.0" } },
      others: [{ version: "1.2.16", dependents: ["alchemy"] }],
    });
  });

  it("resolves a name only a direct dependency bundles", () => {
    expect(Refs.resolve(bundling(CORE_BUNDLES), "tsdown")).toEqual({
      _tag: "Found",
      ref: {
        _tag: "Bundled",
        package: { name: "tsdown", version: "0.23.9" },
        bundler: core,
      },
      others: [],
    });
  });

  it("lists each bundler when direct dependencies bundle different versions", () => {
    const other = { name: "other-core", version: "2.0.0" };
    expect(
      Refs.resolve(
        bundling(
          new Map([
            ...CORE_BUNDLES,
            ["other", new Map([["tsdown", "0.24.0"]])],
          ]),
          [["other", other]],
        ),
        "tsdown",
      ),
    ).toEqual({
      _tag: "Ambiguous",
      name: "tsdown",
      candidates: [
        {
          name: "tsdown",
          version: "0.23.9",
          dependents: ["@voidzero-dev/vite-plus-core@8.4.2000"],
        },
        { name: "tsdown", version: "0.24.0", dependents: ["other-core@2.0.0"] },
      ],
    });
  });
});

describe("cached repositories", () => {
  const EXECUTOR = Repo.make("UsefulSoftwareCo/executor");
  const caching = (...cachedRepos: Repo[]): Refs.Context => ({
    ...context,
    cachedRepos,
  });

  it("resolves a cached repository by its name, ignoring case and punctuation", () => {
    for (const name of ["executor", "Executor", "useful-software-co-executor"])
      expect(Refs.resolve(caching(EXECUTOR), name)).toEqual({
        _tag: "Found",
        ref: { _tag: "Repo", repo: EXECUTOR },
        others: [],
      });
  });

  it("lists every cached repository that shares the name", () => {
    const fork = Repo.make("someone/Executor");
    expect(Refs.resolve(caching(EXECUTOR, fork), "executor")).toEqual({
      _tag: "Ambiguous",
      name: "executor",
      candidates: [
        { name: EXECUTOR, version: "default branch", dependents: [] },
        { name: fork, version: "default branch", dependents: [] },
      ],
    });
  });

  it("prefers the project's lock over a cached repository of the same name", () => {
    expect(
      Refs.resolve(caching(Repo.make("Effect-TS/effect")), "effect"),
    ).toMatchObject({ _tag: "Found", ref: { _tag: "Lock" } });
  });

  it("finds a cached repository by its slug in any case", () => {
    expect(
      Refs.cachedRepo(
        caching(EXECUTOR),
        Repo.make("usefulsoftwareco/EXECUTOR"),
      ),
    ).toEqual(Option.some(EXECUTOR));
  });

  it("lists cached repositories after the other refs", () => {
    expect(Refs.all(caching(EXECUTOR)).at(-1)).toEqual({
      _tag: "Repo",
      repo: EXECUTOR,
    });
  });
});

describe("all", () => {
  it("lists the project's refs in place of the globals they override", () => {
    const fork = Repo.make("me/t3code-fork");
    const names = Refs.all(
      declaring(
        new Map([
          ["mcp-server-mail", { repo: MAIL, tag: "2.4.0" }],
          ["t3code", { repo: fork, tag: "v1" }],
        ]),
      ),
    );
    expect(names.filter((ref) => ref._tag === "Tag")).toEqual([
      { _tag: "Tag", name: "mcp-server-mail", repo: MAIL, tag: "2.4.0" },
      { _tag: "Tag", name: "t3code", repo: fork, tag: "v1" },
    ]);
    expect(names.filter((ref) => Refs.nameOf(ref) === "t3code")).toHaveLength(
      1,
    );
  });

  it("lists an alias at the version its real package bundles", () => {
    expect(
      Refs.all(bundling(CORE_BUNDLES)).filter((ref) => ref._tag !== "Command"),
    ).toEqual([
      {
        _tag: "Bundled",
        package: { name: "vite", version: "8.4.2" },
        bundler: core,
      },
      {
        _tag: "Lock",
        name: "vite-plus",
        package: { name: "vite-plus", version: "1.10.0" },
      },
    ]);
  });
});

describe("versioned", () => {
  it("splits at the last @ after the first character", () => {
    expect(Refs.versioned("@scope/pkg")).toEqual(Option.none());
    expect(Refs.versioned("effect")).toEqual(Option.none());
    expect(Refs.versioned("@scope/pkg@0.7.34")).toEqual(
      Option.some({ name: "@scope/pkg", version: "0.7.34" }),
    );
    expect(Refs.versioned("pkg@latest")).toEqual(
      Option.some({ name: "pkg", version: "latest" }),
    );
    expect(Refs.versioned("pkg@")).toEqual(
      Option.some({ name: "pkg", version: "" }),
    );
  });
});

describe("npmName", () => {
  it("takes a package the lock holds at several versions by its name", () => {
    expect(Refs.npmName(context, "@effect/platform")).toEqual({
      _tag: "Npm",
      name: "@effect/platform",
      locked: Option.none(),
    });
  });

  it("stays ambiguous across different names", () => {
    expect(Refs.npmName(context, "tool")).toMatchObject({
      _tag: "Ambiguous",
    });
  });

  it("notes the lock's version, and takes a missing name as given", () => {
    expect(Refs.npmName(context, "platform-node")).toEqual({
      _tag: "Npm",
      name: "@effect/platform-node",
      locked: Option.some("4.2.1"),
    });
    expect(Refs.npmName(context, "nope")).toEqual({
      _tag: "Npm",
      name: "nope",
      locked: Option.none(),
    });
  });
});
