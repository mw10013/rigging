import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";

import * as Project from "./project.ts";

const failureMessage = (
  exit: Exit.Exit<unknown, { readonly message: string }>,
) =>
  Exit.isFailure(exit)
    ? Option.getOrUndefined(
        Option.map(Exit.findErrorOption(exit), (error) => error.message),
      )
    : undefined;

const withProject = <A, E, R>(
  manifest: unknown,
  use: (root: string) => Effect.Effect<A, E, R>,
) =>
  Effect.acquireUseRelease(
    Effect.sync(() => fs.mkdtempSync(path.join(os.tmpdir(), "refs-project-"))),
    (root) =>
      Effect.sync(() => {
        fs.writeFileSync(
          path.join(root, "package.json"),
          JSON.stringify(manifest),
        );
      }).pipe(Effect.andThen(use(root))),
    (root) =>
      Effect.sync(() => {
        fs.rmSync(root, { recursive: true, force: true });
      }),
  );

describe("references", () => {
  it("keeps scoped package names out of reference and directory names", () => {
    expect(Project.sources.astryx).toStrictEqual({
      repository: "meta/astryx",
      dependency: "@astryxdesign/core",
      tag: "v",
    });
    expect(
      (Object.keys(Project.sources) as Project.Reference[]).filter(
        (reference) => reference.includes("/"),
      ),
    ).toStrictEqual([]);
  });

  it("builds release tags from each reference's prefix", () => {
    expect(Project.tagRef("astryx", "0.7.19")).toBe("refs/tags/v0.7.19");
    expect(Project.tagRef("effect", "4.1.2")).toBe("refs/tags/effect@4.1.2");
  });
});

layer(NodeServices.layer)("Project.version", (it) => {
  it.effect("reads an exact prerelease pin", () =>
    withProject({ dependencies: { xstate: "6.0.0-beta.12" } }, (root) =>
      Effect.gen(function* () {
        expect(yield* Project.version(root, "xstate")).toBe("6.0.0-beta.12");
      }),
    ),
  );

  it.effect("reads a devDependencies pin", () =>
    withProject(
      { devDependencies: { "@astryxdesign/core": "0.7.19" } },
      (root) =>
        Effect.gen(function* () {
          expect(yield* Project.version(root, "astryx")).toBe("0.7.19");
        }),
    ),
  );

  it.effect("reads catalog:default from the top-level catalog", () =>
    withProject({ dependencies: { effect: "catalog:default" } }, (root) =>
      Effect.gen(function* () {
        fs.writeFileSync(
          path.join(root, "pnpm-workspace.yaml"),
          "catalog:\n  effect: 4.1.4\n",
        );
        expect(yield* Project.version(root, "effect")).toBe("4.1.4");
      }),
    ),
  );

  it.effect("names the package when it is not declared", () =>
    withProject({ dependencies: { xstate: "5.0.0" } }, (root) =>
      Effect.gen(function* () {
        const exit = yield* Effect.exit(Project.version(root, "astryx"));
        expect(failureMessage(exit)).toBe(
          `${path.join(root, "package.json")}: @astryxdesign/core is not declared`,
        );
      }),
    ),
  );

  it.effect("rejects a prerelease range instead of resolving it", () =>
    withProject({ dependencies: { xstate: "^6.0.0-beta.12" } }, (root) =>
      Effect.gen(function* () {
        const exit = yield* Effect.exit(Project.version(root, "xstate"));
        expect(failureMessage(exit)).toBe(
          `${path.join(root, "package.json")}: xstate must have an exact version pin`,
        );
      }),
    ),
  );
});

const facts = (overrides: Partial<Project.GitFacts>): Project.GitFacts => ({
  root: "/work/app",
  gitDir: "/work/app/.git",
  common: "/work/app/.git",
  coreWorktree: Option.none(),
  bare: false,
  ...overrides,
});

const linkedFacts = {
  root: "/work/linked",
  gitDir: "/work/app/.git/worktrees/linked",
};

const BARE = Result.fail(
  "/work/linked belongs to a bare repository, which has no main checkout to hold refs/",
);

layer(Path.layer)("Project.locate", (it) => {
  const cases: readonly (readonly [
    string,
    Project.GitFacts,
    Result.Result<Project.Checkout, string>,
  ])[] = [
    [
      "a checkout whose git dir is the common dir is the main checkout",
      facts({ coreWorktree: Option.some("/elsewhere"), bare: true }),
      Result.succeed({
        _tag: "Main",
        root: "/work/app",
        refs: "/work/app/refs",
      }),
    ],
    [
      "a linked worktree takes core.worktree first",
      facts({
        ...linkedFacts,
        coreWorktree: Option.some("/work/core"),
        bare: true,
      }),
      Result.succeed({
        _tag: "Linked",
        root: "/work/linked",
        main: "/work/core",
        common: "/work/app/.git",
        refs: "/work/core/refs",
      }),
    ],
    [
      "core.worktree naming the checkout itself is the main checkout",
      facts({ ...linkedFacts, coreWorktree: Option.some("/work/linked") }),
      Result.succeed({
        _tag: "Main",
        root: "/work/linked",
        refs: "/work/linked/refs",
      }),
    ],
    [
      "a bare repository has no main checkout, even with a .git common dir",
      facts({ ...linkedFacts, bare: true }),
      BARE,
    ],
    [
      "a bare repository has no main checkout",
      facts({ ...linkedFacts, common: "/work/repo.git", bare: true }),
      BARE,
    ],
    [
      "a .git common dir's parent is the main checkout",
      facts(linkedFacts),
      Result.succeed({
        _tag: "Linked",
        root: "/work/linked",
        main: "/work/app",
        common: "/work/app/.git",
        refs: "/work/app/refs",
      }),
    ],
    [
      "any other common dir names no main checkout, so it is refused",
      facts({
        ...linkedFacts,
        gitDir: "/work/repo.git/worktrees/linked",
        common: "/work/repo.git",
      }),
      Result.fail(
        "/work/linked is a linked worktree of a repository whose Git directory, /work/repo.git, lives apart from its main checkout. Git does not record where that checkout is, so refs/ has no known place. Run this in the main checkout instead",
      ),
    ],
  ];
  for (const [name, input, expected] of cases)
    it.effect(name, () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        expect(
          Result.mapError(
            Project.locate(input, path),
            (error) => error.message,
          ),
        ).toStrictEqual(expected);
      }),
    );
});

const WANT: Project.Want = { repository: "Effect-TS/effect", version: "4.1.4" };

const snapshotOf = (repository: string, version: string) => ({
  repository,
  version,
  commit: "0".repeat(40),
  fetchedAt: "2026-01-01T00:00:00.000Z",
});

const CURRENT = snapshotOf("Effect-TS/effect", "4.1.4");
const OTHER_REPOSITORY = snapshotOf("someone/effect", "4.1.4");
const STALE = snapshotOf("Effect-TS/effect", "4.1.3");
const STALE_OTHER_REPOSITORY = snapshotOf("someone/effect", "4.1.3");

const pins = (...versions: string[]): Project.OtherPin[] =>
  versions.map((version, index) => ({
    directory: `/work/other-${String(index)}`,
    version,
  }));

const reuse = (snapshot: typeof CURRENT): Project.Plan => ({
  _tag: "Reuse",
  snapshot,
});
const download = (replacing?: typeof CURRENT): Project.Plan => ({
  _tag: "Download",
  replacing: Option.fromUndefinedOr(replacing),
});
const UNMANAGED: Project.Plan = {
  _tag: "Refuse",
  reason: { _tag: "Unmanaged" },
};
const pinnedElsewhere = (directory: string, version: string): Project.Plan => ({
  _tag: "Refuse",
  reason: { _tag: "PinnedElsewhere", directory, version },
});

describe("Project.decide", () => {
  const others = {
    "no other worktree": pins(),
    "another worktree pins the snapshot's version": pins("4.1.3"),
    "another worktree pins an unrelated version": pins("4.0.0"),
    "another worktree pins the wanted version": pins("4.1.4"),
  };
  const table: readonly (readonly [
    string,
    Project.Found,
    Readonly<Record<keyof typeof others, Project.Plan>>,
  ])[] = [
    [
      "nothing at refs/<name>",
      { _tag: "Missing" },
      {
        "no other worktree": download(),
        "another worktree pins the snapshot's version": download(),
        "another worktree pins an unrelated version": download(),
        "another worktree pins the wanted version": download(),
      },
    ],
    [
      "a folder without .ref.json",
      { _tag: "Unmanaged" },
      {
        "no other worktree": UNMANAGED,
        "another worktree pins the snapshot's version": UNMANAGED,
        "another worktree pins an unrelated version": UNMANAGED,
        "another worktree pins the wanted version": UNMANAGED,
      },
    ],
    [
      "a snapshot of the wanted repository and version",
      { _tag: "Snapshot", snapshot: CURRENT },
      {
        "no other worktree": reuse(CURRENT),
        "another worktree pins the snapshot's version": reuse(CURRENT),
        "another worktree pins an unrelated version": reuse(CURRENT),
        "another worktree pins the wanted version": reuse(CURRENT),
      },
    ],
    [
      "a snapshot of another repository at the wanted version",
      { _tag: "Snapshot", snapshot: OTHER_REPOSITORY },
      {
        "no other worktree": download(OTHER_REPOSITORY),
        "another worktree pins the snapshot's version":
          download(OTHER_REPOSITORY),
        "another worktree pins an unrelated version":
          download(OTHER_REPOSITORY),
        "another worktree pins the wanted version": download(OTHER_REPOSITORY),
      },
    ],
    [
      "a snapshot of another version",
      { _tag: "Snapshot", snapshot: STALE },
      {
        "no other worktree": download(STALE),
        "another worktree pins the snapshot's version": pinnedElsewhere(
          "/work/other-0",
          "4.1.3",
        ),
        "another worktree pins an unrelated version": download(STALE),
        "another worktree pins the wanted version": download(STALE),
      },
    ],
    [
      "a snapshot of another repository and version",
      { _tag: "Snapshot", snapshot: STALE_OTHER_REPOSITORY },
      {
        "no other worktree": download(STALE_OTHER_REPOSITORY),
        "another worktree pins the snapshot's version": pinnedElsewhere(
          "/work/other-0",
          "4.1.3",
        ),
        "another worktree pins an unrelated version": download(
          STALE_OTHER_REPOSITORY,
        ),
        "another worktree pins the wanted version": download(
          STALE_OTHER_REPOSITORY,
        ),
      },
    ],
  ];
  for (const [foundName, found, expected] of table)
    for (const [othersName, other] of Object.entries(others))
      it(`${foundName}, ${othersName}`, () => {
        expect(Project.decide(found, WANT, other)).toStrictEqual(
          expected[othersName as keyof typeof others],
        );
      });

  it("names the first other worktree, in worktree list order, that pins the snapshot", () => {
    expect(
      Project.decide(
        { _tag: "Snapshot", snapshot: STALE },
        WANT,
        pins("4.0.0", "4.1.3", "4.1.3"),
      ),
    ).toStrictEqual(pinnedElsewhere("/work/other-1", "4.1.3"));
  });
});
