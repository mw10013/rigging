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

const GITHUB_STUB = `import * as fs from "node:fs";
const routes = JSON.parse(process.env.GITHUB_ROUTES ?? "{}");
globalThis.fetch = async (input) => {
  const url = new URL(input instanceof Request ? input.url : input);
  fs.appendFileSync(process.env.GITHUB_LOG, url.href + "\\n");
  const route = routes[url.origin + url.pathname];
  if (route === undefined) throw new TypeError("offline");
  return Response.json(route.body, { status: route.status });
};
`;

const requested = () => {
  const log = path.join(scratch, "github.log");
  return fs.existsSync(log)
    ? fs.readFileSync(log, "utf8").trim().split("\n")
    : [];
};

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

const declare = (rigging: unknown) => {
  fs.writeFileSync(
    path.join(scratch, "project", "package.json"),
    JSON.stringify({ name: "project", rigging }),
  );
};

const git = (cwd: string, ...args: string[]) => {
  const result = spawnSync("git", args, {
    cwd,
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@t",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@t",
    },
    encoding: "utf8",
  });
  if (result.status !== 0)
    throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
};

const run = (
  cwd: string,
  args: readonly string[],
  env: Record<string, string> = {},
) => {
  const result = spawnSync("vpx", [ENTRY, "refs", ...args], {
    cwd,
    env: {
      ...process.env,
      XDG_CACHE_HOME: path.join(scratch, "cache"),
      NODE_OPTIONS: `--import ${path.join(scratch, "github.mjs")}`,
      GITHUB_LOG: path.join(scratch, "github.log"),
      ...env,
    },
    encoding: "utf8",
  });
  return { code: result.status, stdout: result.stdout, stderr: result.stderr };
};

const rigging = (cwd: string, ...args: string[]) => run(cwd, args);

beforeEach(() => {
  scratch = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "rigging-refs-")),
  );
  fs.writeFileSync(path.join(scratch, "github.mjs"), GITHUB_STUB);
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
      expect(result.stderr).toContain("GitHub search failed");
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

describe("rigging refs with package.json refs", () => {
  it(
    "lists a declared ref at its tag with package.json as its origin",
    () => {
      declare({
        refs: {
          "mcp-server-mail": {
            repo: "Infomaniak/mcp-server-mail",
            tag: "2.4.0",
          },
        },
      });
      const result = rigging(path.join(scratch, "project"), "list");
      expect(result.code).toBe(0);
      expect(result.stdout).toMatch(
        /^mcp-server-mail\s+2\.4\.0\s+package\.json\s+not downloaded$/mu,
      );
    },
    TIMEOUT,
  );

  it(
    "lists the globals where no package.json declares refs",
    () => {
      const result = rigging(path.join(scratch, "project"), "list");
      expect(result.code).toBe(0);
      expect(result.stdout).toMatch(/^t3code\s.*\sglobal\s/mu);
    },
    TIMEOUT,
  );

  it(
    "fails naming package.json when rigging.refs is invalid",
    () => {
      declare({ refs: { "mcp-server-mail": { repo: "not a repo", tag: "" } } });
      const result = rigging(path.join(scratch, "project"), "list");
      expect(result.code).not.toBe(0);
      expect(result.stderr).toContain(
        `${path.join(scratch, "project", "package.json")}: rigging.refs is invalid`,
      );
    },
    TIMEOUT,
  );

  it(
    "fails naming package.json and the lock when a ref has a locked package's name",
    () => {
      declare({ refs: { "pure-rand": { repo: "a/b", tag: "1.0" } } });
      const result = rigging(
        path.join(scratch, "project"),
        "path",
        "pure-rand",
      );
      expect(result.code).not.toBe(0);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain(
        `${path.join(scratch, "project", "package.json")}: rigging.refs.pure-rand has the name of a package in ${path.join(scratch, "project", "pnpm-lock.yaml")}`,
      );
    },
    TIMEOUT,
  );

  it(
    "keeps a copy for each tag projects declare under one name",
    () => {
      const remote = path.join(scratch, "remotes", "a", "mail.git");
      fs.mkdirSync(remote, { recursive: true });
      git(remote, "init", "-q");
      const cached = ["1.0", "release/2.0", "3.0"].map((tag) => {
        git(remote, "commit", "-q", "--allow-empty", "-m", tag);
        git(remote, "tag", tag);
        const copy = path.join(
          scratch,
          "cache",
          "rigging",
          "refs",
          "v1",
          `a/mail@${git(remote, "rev-parse", "HEAD")}`,
        );
        fs.mkdirSync(copy, { recursive: true });
        return { tag, copy };
      });
      for (const { tag, copy } of [...cached, ...cached]) {
        declare({ refs: { mail: { repo: "a/mail", tag } } });
        const result = run(path.join(scratch, "project"), ["path", "mail"], {
          GIT_CONFIG_COUNT: "1",
          GIT_CONFIG_KEY_0: `url.${path.join(scratch, "remotes")}/.insteadOf`,
          GIT_CONFIG_VALUE_0: "https://github.com/",
        });
        expect(result.stderr).toBe("");
        expect(result.stdout.trim()).toBe(copy);
      }
      for (const { copy } of cached) expect(fs.existsSync(copy)).toBe(true);
    },
    TIMEOUT,
  );
});

describe("rigging refs with GitHub repositories", () => {
  const remotes = () => ({
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: `url.${path.join(scratch, "remotes")}/.insteadOf`,
    GIT_CONFIG_VALUE_0: "https://github.com/",
  });

  it(
    "resolves a slug in any case to one copy, then the cached repository by its name",
    () => {
      const remote = path.join(
        scratch,
        "remotes",
        "UsefulSoftwareCo",
        "executor.git",
      );
      fs.mkdirSync(remote, { recursive: true });
      git(remote, "init", "-q");
      git(remote, "commit", "-q", "--allow-empty", "-m", "head");
      const copy = path.join(
        scratch,
        "cache",
        "rigging",
        "refs",
        "v1",
        `UsefulSoftwareCo/executor@${git(remote, "rev-parse", "HEAD")}`,
      );
      fs.mkdirSync(copy, { recursive: true });
      const project = path.join(scratch, "project");
      const env = {
        ...remotes(),
        GITHUB_ROUTES: JSON.stringify({
          "https://api.github.com/repos/usefulsoftwareco/EXECUTOR": {
            status: 200,
            body: { full_name: "UsefulSoftwareCo/executor" },
          },
        }),
      };
      for (const name of [
        "usefulsoftwareco/EXECUTOR",
        "UsefulSoftwareCo/executor",
        "executor",
      ]) {
        const result = run(project, ["path", name], env);
        expect(result.stderr).toBe("");
        expect(result.stdout.trim()).toBe(copy);
      }
      expect(requested()).toEqual([
        "https://api.github.com/repos/usefulsoftwareco/EXECUTOR",
      ]);
      const listed = run(project, ["list"], env);
      expect(listed.stdout).toMatch(
        new RegExp(
          `^UsefulSoftwareCo/executor\\s+default branch\\s+cached\\s+${copy}$`,
          "mu",
        ),
      );
    },
    TIMEOUT,
  );

  it(
    "fails naming a slug GitHub does not have",
    () => {
      const result = run(path.join(scratch, "project"), ["path", "a/missing"], {
        GITHUB_ROUTES: JSON.stringify({
          "https://api.github.com/repos/a/missing": { status: 404, body: {} },
        }),
      });
      expect(result.code).not.toBe(0);
      expect(result.stderr).toContain("GitHub has no repository a/missing");
    },
    TIMEOUT,
  );

  it(
    "lists GitHub's repositories with a missing ref's name, by stars, and downloads nothing",
    () => {
      const repository = (full_name: string, stars: number) => ({
        full_name,
        stargazers_count: stars,
        description: `${full_name} description`,
      });
      const result = run(path.join(scratch, "project"), ["path", "executor"], {
        GITHUB_ROUTES: JSON.stringify({
          "https://api.github.com/search/repositories": {
            status: 200,
            body: {
              items: [
                repository("someone/executor-tools", 900),
                repository("someone/executor", 5),
                repository("UsefulSoftwareCo/executor", 120),
              ],
            },
          },
        }),
      });
      expect(result.code).not.toBe(0);
      expect(result.stdout).toBe("");
      expect(result.stderr).toMatch(
        /UsefulSoftwareCo\/executor {2}★120 {2}UsefulSoftwareCo\/executor description\n.*someone\/executor {2}★5/u,
      );
      expect(result.stderr).not.toContain("executor-tools");
      expect(result.stderr).toContain(
        "Run `rigging refs path <owner>/<repo>` with the one the user means.",
      );
      expect(
        fs.existsSync(
          path.join(scratch, "cache", "rigging", "refs", "v1", "index"),
        ),
      ).toBe(false);
    },
    TIMEOUT,
  );

  it(
    "lists the closest repositories when none has the missing ref's name",
    () => {
      const result = run(path.join(scratch, "project"), ["path", "exec"], {
        GITHUB_ROUTES: JSON.stringify({
          "https://api.github.com/search/repositories": {
            status: 200,
            body: {
              items: [
                {
                  full_name: "a/executor",
                  stargazers_count: 1,
                  description: null,
                },
              ],
            },
          },
        }),
      });
      expect(result.code).not.toBe(0);
      expect(result.stderr).toContain("the closest:");
      expect(result.stderr).toMatch(/^ {2}a\/executor {2}★1$/mu);
    },
    TIMEOUT,
  );
});
