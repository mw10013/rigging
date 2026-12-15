import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

const ENTRY = path.resolve(import.meta.dirname, "../../bin/rigging.ts");
const TIMEOUT = 60_000;

const LOCK = `lockfileVersion: '9.0'

importers:

  .:
    dependencies:
      effect:
        specifier: 4.2.1
        version: 4.2.1
      vite:
        specifier: npm:@x/core@1.0.0
        version: '@x/core@1.0.0'

  packages/app:
    dependencies:
      effect:
        specifier: 3.19.0
        version: 3.19.0

packages:

  '@x/core@1.0.0':
    resolution: {integrity: sha512-x}

  effect@3.19.0:
    resolution: {integrity: sha512-a}

  effect@4.2.1:
    resolution: {integrity: sha512-b}

  pure-rand@6.1.0:
    resolution: {integrity: sha512-c}

  pure-rand@7.0.1:
    resolution: {integrity: sha512-d}

snapshots:

  '@x/core@1.0.0': {}

  effect@3.19.0:
    dependencies:
      pure-rand: 6.1.0

  effect@4.2.1:
    dependencies:
      pure-rand: 7.0.1

  pure-rand@6.1.0: {}

  pure-rand@7.0.1: {}
`;

let scratch: string;

const install = (importer: string, declared: string, manifest: object) => {
  const directory = path.join(
    scratch,
    "project",
    importer,
    "node_modules",
    declared,
  );
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(
    path.join(directory, "package.json"),
    JSON.stringify(manifest),
  );
};

const rigging = (cwd: string, ...args: string[]) => {
  const result = spawnSync("vpx", [ENTRY, "refs", ...args], {
    cwd,
    env: { ...process.env, XDG_CACHE_HOME: path.join(scratch, "cache") },
    encoding: "utf8",
  });
  return { code: result.status, stdout: result.stdout, stderr: result.stderr };
};

beforeEach(() => {
  scratch = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "rigging-refs-")),
  );
  fs.mkdirSync(path.join(scratch, "project", ".git"), { recursive: true });
  fs.mkdirSync(path.join(scratch, "project", "packages", "app"), {
    recursive: true,
  });
  fs.writeFileSync(path.join(scratch, "project", "pnpm-lock.yaml"), LOCK);
  install(".", "effect", { name: "effect", version: "4.2.1" });
  install(".", "vite", {
    name: "@x/core",
    version: "1.0.0",
    bundledVersions: { vite: "8.4.2", tsdown: "0.23.9" },
  });
  install("packages/app", "effect", { name: "effect", version: "3.19.0" });
});

afterEach(() => {
  fs.rmSync(scratch, { recursive: true, force: true });
});

describe("rigging refs path", () => {
  it(
    "fails naming the project's direct dependencies when no ref matches",
    () => {
      const result = rigging(
        path.join(scratch, "project", "packages", "app"),
        "path",
        "nope",
      );
      expect(result.code).not.toBe(0);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain("no ref named nope");
      expect(result.stderr).toMatch(/available: .*effect.*t3code/u);
    },
    TIMEOUT,
  );

  it(
    "prints no path and lists each version when the lock holds several",
    () => {
      const result = rigging(
        path.join(scratch, "project"),
        "path",
        "pure-rand",
      );
      expect(result.code).not.toBe(0);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain("pure-rand 6.1.0 (via effect)");
      expect(result.stderr).toContain("pure-rand 7.0.1 (via effect)");
    },
    TIMEOUT,
  );
});

describe("rigging refs list", () => {
  it(
    "reads the project's document of a lockfile pnpm 12 writes in two",
    () => {
      fs.writeFileSync(
        path.join(scratch, "project", "pnpm-lock.yaml"),
        `---\nlockfileVersion: '9.0'\n\nimporters:\n\n  .:\n    packageManagerDependencies:\n      pnpm:\n        specifier: 12.16.1\n        version: 12.16.1\n\n---\n${LOCK}`,
      );
      const result = rigging(path.join(scratch, "project"), "list");
      expect(result.code).toBe(0);
      expect(result.stdout).toMatch(
        /^effect\s+4\.2\.1\s+lock\s+not downloaded$/mu,
      );
    },
    TIMEOUT,
  );

  it(
    "lists the workspace package's dependencies without downloading",
    () => {
      const result = rigging(
        path.join(scratch, "project", "packages", "app"),
        "list",
      );
      expect(result.code).toBe(0);
      expect(result.stdout).toMatch(
        /^effect\s+3\.19\.0\s+lock\s+not downloaded$/mu,
      );
      expect(fs.existsSync(path.join(scratch, "cache"))).toBe(false);
    },
    TIMEOUT,
  );

  it(
    "lists an alias at the version its installed real package bundles",
    () => {
      const result = rigging(path.join(scratch, "project"), "list");
      expect(result.code).toBe(0);
      expect(result.stdout).toMatch(
        /^vite\s+8\.4\.2\s+bundled in @x\/core@1\.0\.0\s+not downloaded$/mu,
      );
    },
    TIMEOUT,
  );
});
