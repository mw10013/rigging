import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";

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
