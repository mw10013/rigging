import { describe, expect, it } from "@effect/vitest";
import * as Yaml from "effect/encoding/Yaml";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import * as PnpmLock from "./pnpm-lock.ts";

const LOCK = `
lockfileVersion: '9.0'

importers:

  .:
    dependencies:
      effect:
        specifier: 4.2.1
        version: 4.2.1
      vite:
        specifier: 'catalog:'
        version: '@voidzero-dev/vite-plus-core@8.4.2000(@types/node@24.19.2)'
    devDependencies:
      '@effect/vitest':
        specifier: 4.2.1
        version: 4.2.1(effect@4.2.1)
      local:
        specifier: link:packages/local
        version: link:packages/local

  packages/app:
    dependencies:
      effect:
        specifier: 3.19.0
        version: 3.19.0

packages:

  '@effect/vitest@4.2.1':
    resolution: {integrity: sha512-a}

  '@voidzero-dev/vite-plus-core@8.4.2000':
    resolution: {integrity: sha512-b}

  effect@3.19.0:
    resolution: {integrity: sha512-c}

  effect@4.2.1:
    resolution: {integrity: sha512-d}

  fast-check@3.23.2:
    resolution: {integrity: sha512-e}

  other@1.0.0:
    resolution: {integrity: sha512-f}

  pure-rand@6.1.0:
    resolution: {integrity: sha512-g}

  pure-rand@7.0.1:
    resolution: {integrity: sha512-h}

snapshots:

  '@effect/vitest@4.2.1(effect@4.2.1)':
    dependencies:
      effect: 4.2.1

  '@voidzero-dev/vite-plus-core@8.4.2000(@types/node@24.19.2)': {}

  effect@3.19.0:
    dependencies:
      fast-check: 3.23.2

  effect@4.2.1:
    dependencies:
      fast-check: 3.23.2

  fast-check@3.23.2:
    dependencies:
      pure-rand: 6.1.0

  other@1.0.0:
    optionalDependencies:
      pure-rand: 7.0.1

  pure-rand@6.1.0: {}

  pure-rand@7.0.1: {}
`;

const lock = Schema.decodeUnknownSync(PnpmLock.Lockfile)(
  Result.getOrThrow(Yaml.parse(LOCK)),
);

const choose = (name: string, importer = ".") =>
  PnpmLock.choose(PnpmLock.project(lock, importer), name);

describe("choose", () => {
  it("picks the importer's direct dependency and notes the lock's other versions", () => {
    expect(choose("effect")).toEqual({
      _tag: "Primary",
      package: { name: "effect", version: "4.2.1" },
      others: [{ version: "3.19.0", dependents: ["packages/app"] }],
    });
  });

  it("strips the peer suffix from a direct dependency's version", () => {
    expect(choose("@effect/vitest")).toEqual({
      _tag: "Primary",
      package: { name: "@effect/vitest", version: "4.2.1" },
      others: [],
    });
  });

  it("resolves an alias to the real package", () => {
    expect(choose("vite")).toEqual({
      _tag: "Primary",
      package: { name: "@voidzero-dev/vite-plus-core", version: "8.4.2000" },
      others: [],
    });
  });

  it("picks a workspace package's own direct dependency over the root's", () => {
    expect(choose("effect", "packages/app")).toEqual({
      _tag: "Primary",
      package: { name: "effect", version: "3.19.0" },
      others: [{ version: "4.2.1", dependents: ["@effect/vitest", "."] }],
    });
  });

  it("picks a transitive package's only version", () => {
    expect(choose("fast-check")).toEqual({
      _tag: "Primary",
      package: { name: "fast-check", version: "3.23.2" },
      others: [],
    });
  });

  it("lists every version of a transitive package with what depends on it", () => {
    expect(choose("pure-rand")).toEqual({
      _tag: "Several",
      installs: [
        { version: "6.1.0", dependents: ["fast-check"] },
        { version: "7.0.1", dependents: ["other"] },
      ],
    });
  });

  it("finds neither a workspace link nor a package the lock lacks", () => {
    expect(choose("local")._tag).toBe("Absent");
    expect(choose("missing")._tag).toBe("Absent");
  });
});

describe("importerOf", () => {
  it("is the nearest importer at or above the folder", () => {
    expect(PnpmLock.importerOf(lock, "packages/app")).toBe("packages/app");
    expect(PnpmLock.importerOf(lock, "packages/app/src/deep")).toBe(
      "packages/app",
    );
    expect(PnpmLock.importerOf(lock, "packages")).toBe(".");
    expect(PnpmLock.importerOf(lock, "")).toBe(".");
  });
});
