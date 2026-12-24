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

describe("rigging refs purge and forget", () => {
  const DAY = 86_400_000;
  const cacheOf = (...parts: string[]) =>
    path.join(scratch, "cache", "rigging", "refs", "v1", ...parts);
  const age = (file: string, days: number) => {
    const at = new Date(Date.now() - days * DAY);
    fs.utimesSync(file, at, at);
  };
  const usedOf = (repo: string, commit: string) =>
    cacheOf("index", "used", `${repo}@${commit}`);
  const cached = (repo: string, commit: string, usedDaysAgo?: number) => {
    const copy = cacheOf(`${repo}@${commit}`);
    fs.mkdirSync(copy, { recursive: true });
    if (usedDaysAgo !== undefined) {
      const marker = usedOf(repo, commit);
      fs.mkdirSync(path.dirname(marker), { recursive: true });
      fs.writeFileSync(marker, "");
      age(marker, usedDaysAgo);
    }
    return copy;
  };
  const index = (file: string, value: object) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(value));
    return file;
  };
  const pointer = (repo: string, commit: string) => ({
    version: "HEAD",
    checkedAt: new Date().toISOString(),
    current: { repo, commit },
    previous: { repo, commit: "f".repeat(40) },
  });
  const removed = (stdout: string) => stdout.trim().split("\n").toSorted();
  const remoteOf = (repo: string) => {
    const remote = path.join(scratch, "remotes", `${repo}.git`);
    fs.mkdirSync(remote, { recursive: true });
    git(remote, "init", "-q");
    return remote;
  };
  const commitIn = (remote: string, repo: string) => {
    git(remote, "commit", "-q", "--allow-empty", "-m", "next");
    return cached(repo, git(remote, "rev-parse", "HEAD"));
  };
  const local = () => ({
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: `url.${path.join(scratch, "remotes")}/.insteadOf`,
    GIT_CONFIG_VALUE_0: "https://github.com/",
  });

  it(
    "purges copies unused for 30 days and the index entries left without a copy",
    () => {
      const project = path.join(scratch, "project");
      const [old, recent, unmarked] = ["1", "2", "3"].map((c) =>
        c.repeat(40),
      ) as [string, string, string];
      const stale = cached("a/old", old, 31);
      const kept = cached("a/new", recent, 29);
      const fresh = cached("a/unmarked", unmarked);
      const orphans = [
        index(cacheOf("index", "npm", "old@1.0.0.json"), {
          repo: "a/old",
          commit: old,
        }),
        index(cacheOf("index", "tag", "a", "old@v1.json"), {
          repo: "a/old",
          commit: old,
        }),
        index(cacheOf("index", "global", "tool.json"), pointer("a/old", old)),
      ];
      const live = index(cacheOf("index", "npm", "new@1.0.0.json"), {
        repo: "a/new",
        commit: recent,
      });
      index(cacheOf("index", "repo", "a", "old.json"), pointer("a/old", old));

      const first = rigging(project, "purge");
      expect(first.stderr).toBe("");
      expect(removed(first.stdout)).toEqual(
        [stale, ...orphans].map((file) => `removed ${file}`).toSorted(),
      );
      expect(fs.existsSync(kept)).toBe(true);
      expect(fs.existsSync(fresh)).toBe(true);
      expect(fs.existsSync(live)).toBe(true);
      expect(rigging(project, "list").stdout).toMatch(
        /^a\/old\s+default branch\s+cached\s+not downloaded$/mu,
      );

      age(usedOf("a/unmarked", unmarked), 31);
      expect(rigging(project, "purge").stdout).toBe(`removed ${fresh}\n`);
      expect(rigging(project, "purge").stdout).toBe(
        "nothing to purge: every cached copy was used in the last 30 days\n",
      );
    },
    TIMEOUT,
  );

  it(
    "purges markers whose copy is gone and folders left empty",
    () => {
      const project = path.join(scratch, "project");
      const [gone, last, busy] = ["4", "5", "6"].map((c) => c.repeat(40)) as [
        string,
        string,
        string,
      ];
      fs.rmSync(cached("b/gone", gone, 2), { recursive: true });
      fs.rmSync(cached("d/busy", busy, 0), { recursive: true });
      cached("c/last", last, 31);
      index(cacheOf("index", "tag", "c", "last@v1.json"), {
        repo: "c/last",
        commit: last,
      });

      const result = rigging(project, "purge");
      expect(result.stderr).toBe("");
      expect(removed(result.stdout)).toEqual(
        [
          cacheOf(`c/last@${last}`),
          cacheOf("index", "tag", "c", "last@v1.json"),
          usedOf("b/gone", gone),
        ]
          .map((file) => `removed ${file}`)
          .toSorted(),
      );
      for (const folder of [
        cacheOf("b"),
        cacheOf("c"),
        cacheOf("index", "used", "b"),
        cacheOf("index", "used", "c"),
        cacheOf("index", "tag", "c"),
      ])
        expect(fs.existsSync(folder), folder).toBe(false);
      expect(fs.existsSync(usedOf("d/busy", busy))).toBe(true);
    },
    TIMEOUT,
  );

  it(
    "purges from path at most once a day, printing only the path",
    () => {
      const remote = remoteOf("a/mail");
      const copy = commitIn(remote, "a/mail");
      git(remote, "tag", "1.0");
      declare({ refs: { mail: { repo: "a/mail", tag: "1.0" } } });
      const project = path.join(scratch, "project");
      const stale = () => cached("a/old", "1".repeat(40), 31);
      const resolved = () => {
        const result = run(project, ["path", "mail"], local());
        expect(result.stderr).toBe("");
        expect(result.stdout).toBe(`${copy}\n`);
      };

      const first = stale();
      resolved();
      expect(fs.existsSync(first)).toBe(false);

      const second = stale();
      resolved();
      expect(fs.existsSync(second)).toBe(true);

      age(cacheOf("index", "purged"), 1.1);
      resolved();
      expect(fs.existsSync(second)).toBe(false);
      expect(fs.existsSync(copy)).toBe(true);
    },
    TIMEOUT,
  );

  it(
    "keeps every copy a repository has pointed to",
    () => {
      const remote = remoteOf("a/tool");
      const project = path.join(scratch, "project");
      const env = {
        ...local(),
        GITHUB_ROUTES: JSON.stringify({
          "https://api.github.com/repos/a/tool": {
            status: 200,
            body: { full_name: "a/tool" },
          },
        }),
      };
      const copies = [1, 2, 3].map(() => {
        const copy = commitIn(remote, "a/tool");
        const file = cacheOf("index", "repo", "a", "tool.json");
        if (fs.existsSync(file))
          fs.writeFileSync(
            file,
            JSON.stringify({
              ...JSON.parse(fs.readFileSync(file, "utf8")),
              checkedAt: new Date(Date.now() - 2 * DAY).toISOString(),
            }),
          );
        const result = run(project, ["path", "a/tool"], env);
        expect(result.stderr).toBe("");
        expect(result.stdout).toBe(`${copy}\n`);
        return copy;
      });
      for (const copy of copies) expect(fs.existsSync(copy)).toBe(true);
    },
    TIMEOUT,
  );

  it(
    "forgets a cached repository by its slug in any case, so its name misses",
    () => {
      const project = path.join(scratch, "project");
      const commit = "1".repeat(40);
      const copy = cached("a/tool", commit, 0);
      const file = index(
        cacheOf("index", "repo", "a", "tool.json"),
        pointer("a/tool", commit),
      );

      const forgotten = rigging(project, "forget", "A/Tool");
      expect(forgotten.stderr).toBe("");
      expect(removed(forgotten.stdout)).toEqual(
        [file, copy].map((removed) => `removed ${removed}`).toSorted(),
      );
      for (const gone of [copy, cacheOf("a"), cacheOf("index", "repo", "a")])
        expect(fs.existsSync(gone), gone).toBe(false);
      expect(requested()).toEqual([]);

      const missed = rigging(project, "path", "tool");
      expect(missed.code).not.toBe(0);
      expect(missed.stderr).toContain("no ref named tool");
    },
    TIMEOUT,
  );

  it(
    "forgets a lock package's entry and copy, then has nothing cached for it",
    () => {
      const project = path.join(scratch, "project");
      const commit = "1".repeat(40);
      const copy = cached("Effect-TS/effect", commit, 0);
      fs.mkdirSync(path.join(copy, "packages", "effect"), { recursive: true });
      const file = index(cacheOf("index", "npm", "effect@4.2.1.json"), {
        repo: "Effect-TS/effect",
        commit,
        directory: "packages/effect",
      });

      const forgotten = rigging(project, "forget", "effect");
      expect(forgotten.stderr).toBe("");
      expect(removed(forgotten.stdout)).toEqual(
        [file, copy].map((removed) => `removed ${removed}`).toSorted(),
      );
      expect(rigging(project, "list").stdout).toMatch(
        /^effect\s+4\.2\.1\s+lock\s+not downloaded$/mu,
      );
      expect(rigging(project, "forget", "effect").stdout).toBe(
        "nothing cached for effect\n",
      );
    },
    TIMEOUT,
  );

  it(
    "fails forget for an ambiguous or missing name without asking GitHub",
    () => {
      const project = path.join(scratch, "project");
      const ambiguous = rigging(project, "forget", "pure-rand");
      expect(ambiguous.code).not.toBe(0);
      expect(ambiguous.stderr).toContain("pure-rand 6.1.0 (via effect)");
      expect(ambiguous.stderr).toContain("pure-rand 7.0.1 (via effect)");

      const missing = rigging(project, "forget", "nope");
      expect(missing.code).not.toBe(0);
      expect(missing.stderr).toMatch(/no ref named nope; available: .*effect/u);
      expect(requested()).toEqual([]);
    },
    TIMEOUT,
  );

  it(
    "purges the whole cache with --all",
    () => {
      const project = path.join(scratch, "project");
      cached("a/new", "2".repeat(40), 0);
      cached("a/unmarked", "3".repeat(40));

      const purged = rigging(project, "purge", "--all");
      expect(purged.stderr).toBe("");
      expect(purged.stdout).toBe(`removed ${cacheOf()}\n`);
      expect(fs.existsSync(cacheOf())).toBe(false);
      expect(rigging(project, "purge", "--all").stdout).toBe(
        `nothing to purge: ${cacheOf()} does not exist\n`,
      );
    },
    TIMEOUT,
  );
});

describe("rigging refs path with a version", () => {
  const REGISTRY = "https://registry.npmjs.org";
  const project = () => path.join(scratch, "project");
  const cacheOf = (...parts: string[]) =>
    path.join(scratch, "cache", "rigging", "refs", "v1", ...parts);
  const releases = (repo: string, tags: readonly string[]) => {
    const remote = path.join(scratch, "remotes", `${repo}.git`);
    fs.mkdirSync(remote, { recursive: true });
    git(remote, "init", "-q");
    return Object.fromEntries(
      tags.map((tag) => {
        git(remote, "commit", "-q", "--allow-empty", "-m", tag);
        git(remote, "tag", tag);
        const copy = cacheOf(`${repo}@${git(remote, "rev-parse", "HEAD")}`);
        fs.mkdirSync(copy, { recursive: true });
        return [tag, copy];
      }),
    );
  };
  const manifest = (version: string, repo: string, directory?: string) => ({
    status: 200,
    body: {
      version,
      repository: { url: `git+https://github.com/${repo}.git`, directory },
    },
  });
  const env = (routes: Record<string, unknown>) => ({
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: `url.${path.join(scratch, "remotes")}/.insteadOf`,
    GIT_CONFIG_VALUE_0: "https://github.com/",
    GITHUB_ROUTES: JSON.stringify(routes),
  });
  const effect = () => {
    const copies = releases("Effect-TS/effect", [
      "effect@4.2.1",
      "effect@4.3.0",
    ]);
    const of = (tag: string) =>
      path.join(copies[tag] ?? "", "packages", "effect");
    return {
      lock: of("effect@4.2.1"),
      next: of("effect@4.3.0"),
      env: env({
        [`${REGISTRY}/effect/4.2.1`]: manifest(
          "4.2.1",
          "Effect-TS/effect",
          "packages/effect",
        ),
        [`${REGISTRY}/effect/4.3.0`]: manifest(
          "4.3.0",
          "Effect-TS/effect",
          "packages/effect",
        ),
        [`${REGISTRY}/effect/latest`]: manifest(
          "4.3.0",
          "Effect-TS/effect",
          "packages/effect",
        ),
        [`${REGISTRY}/effect/nope`]: { status: 404, body: {} },
      }),
    };
  };

  it(
    "gives the requested version, not the lock's, and keeps it when the lock moves there",
    () => {
      const { lock, next, env } = effect();
      const first = run(project(), ["path", "effect@4.3.0"], env);
      expect(first.stderr).toBe("effect 4.3.0 (lock has 4.2.1)\n");
      expect(first.stdout).toBe(`${next}\n`);
      expect(fs.existsSync(cacheOf("index", "npm", "effect@4.2.1.json"))).toBe(
        false,
      );
      expect(requested()).toEqual([`${REGISTRY}/effect/4.3.0`]);

      const again = run(project(), ["path", "effect@4.3.0"], env);
      expect(again.stdout).toBe(`${next}\n`);
      expect(requested()).toHaveLength(1);

      fs.writeFileSync(
        path.join(project(), "pnpm-lock.yaml"),
        LOCK.replaceAll("4.2.1", "4.3.0"),
      );
      install(".", "effect", { name: "effect", version: "4.3.0" });
      const upgraded = run(project(), ["path", "effect"], env);
      expect(upgraded.stdout).toBe(`${next}\n`);
      expect(requested()).toHaveLength(1);
      expect(next).not.toBe(lock);
    },
    TIMEOUT,
  );

  it(
    "asks npm for a dist-tag's version on every call",
    () => {
      const { next, env } = effect();
      for (const _ of [1, 2]) {
        const result = run(project(), ["path", "effect@latest"], env);
        expect(result.stderr).toBe("effect 4.3.0 (latest; lock has 4.2.1)\n");
        expect(result.stdout).toBe(`${next}\n`);
      }
      expect(requested()).toEqual([
        `${REGISTRY}/effect/latest`,
        `${REGISTRY}/effect/4.3.0`,
        `${REGISTRY}/effect/latest`,
      ]);

      const missing = run(project(), ["path", "effect@nope"], env);
      expect(missing.code).not.toBe(0);
      expect(missing.stdout).toBe("");
      expect(missing.stderr).toContain("npm has no effect@nope");
    },
    TIMEOUT,
  );

  it(
    "keeps the lock for a scoped name and resolves an unscoped one with a version",
    () => {
      const copies = releases("a/core", ["v1.0.0", "v2.0.0"]);
      const routes = env({
        [`${REGISTRY}/@x/core/1.0.0`]: manifest("1.0.0", "a/core"),
        [`${REGISTRY}/@x/core/2.0.0`]: manifest("2.0.0", "a/core"),
      });
      const locked = run(project(), ["path", "@x/core"], routes);
      expect(locked.stderr).toBe("");
      expect(locked.stdout).toBe(`${copies["v1.0.0"]}\n`);

      const next = run(project(), ["path", "core@2.0.0"], routes);
      expect(next.stderr).toBe("@x/core 2.0.0 (lock has 1.0.0)\n");
      expect(next.stdout).toBe(`${copies["v2.0.0"]}\n`);
    },
    TIMEOUT,
  );

  it(
    "goes to npm for a name the project does not have",
    () => {
      const copies = releases("a/left-pad", ["v1.3.0"]);
      const result = run(
        project(),
        ["path", "left-pad@1.3.0"],
        env({
          [`${REGISTRY}/left-pad/1.3.0`]: manifest("1.3.0", "a/left-pad"),
        }),
      );
      expect(result.stderr).toBe("left-pad 1.3.0\n");
      expect(result.stdout).toBe(`${copies["v1.3.0"]}\n`);
    },
    TIMEOUT,
  );

  it(
    "fails for a version of a project ref, or no version after the @",
    () => {
      declare({ refs: { mail: { repo: "a/mail", tag: "1.0" } } });
      const tagged = rigging(project(), "path", "mail@2.0");
      expect(tagged.code).not.toBe(0);
      expect(tagged.stderr).toContain(
        "mail is not an npm package or a global tool; a version applies only to those",
      );

      const empty = rigging(project(), "path", "effect@");
      expect(empty.code).not.toBe(0);
      expect(empty.stderr).toContain("effect@ needs a version or a dist-tag");
      expect(requested()).toEqual([]);
    },
    TIMEOUT,
  );

  it(
    "forgets only the requested version's entry and copy",
    () => {
      const { lock, next, env } = effect();
      expect(run(project(), ["path", "effect"], env).stdout).toBe(`${lock}\n`);
      expect(run(project(), ["path", "effect@4.3.0"], env).stdout).toBe(
        `${next}\n`,
      );

      const forgotten = run(project(), ["forget", "effect@4.3.0"], env);
      expect(forgotten.stderr).toBe("");
      expect(forgotten.stdout.trim().split("\n").toSorted()).toEqual(
        [
          cacheOf("index", "npm", "effect@4.3.0.json"),
          path.dirname(path.dirname(next)),
        ]
          .map((file) => `removed ${file}`)
          .toSorted(),
      );
      expect(fs.existsSync(path.dirname(path.dirname(lock)))).toBe(true);
      expect(fs.existsSync(cacheOf("index", "npm", "effect@4.2.1.json"))).toBe(
        true,
      );
    },
    TIMEOUT,
  );

  const blood = () => {
    const bin = path.join(scratch, "bin");
    fs.mkdirSync(bin);
    fs.writeFileSync(
      path.join(bin, "blood"),
      '#!/bin/sh\necho "blood 0.0.22 (#609f4152, store vintage #97d9c993)"\n',
      { mode: 0o755 },
    );
    const copies = releases("anomalyco/blood", ["v0.0.21", "v0.0.22"]);
    return {
      previous: copies["v0.0.21"] ?? "",
      installed: copies["v0.0.22"] ?? "",
      env: { ...env({}), PATH: `${bin}:${process.env.PATH ?? ""}` },
    };
  };

  it(
    "gives a global tool at the installed version, or at the requested one",
    () => {
      const { previous, installed, env } = blood();
      expect(run(project(), ["path", "blood"], env).stdout).toBe(
        `${installed}\n`,
      );
      const older = run(project(), ["path", "blood@0.0.21"], env);
      expect(older.stderr).toBe("blood 0.0.21\n");
      expect(older.stdout).toBe(`${previous}\n`);

      const forgotten = run(project(), ["forget", "blood@0.0.21"], env);
      expect(forgotten.stdout.trim().split("\n").toSorted()).toEqual(
        [cacheOf("index", "tag", "anomalyco", "blood@v0.0.21.json"), previous]
          .map((file) => `removed ${file}`)
          .toSorted(),
      );
      expect(run(project(), ["list"], env).stdout).toMatch(
        new RegExp(`^blood\\s+0\\.0\\.22\\s+global\\s+${installed}$`, "mu"),
      );
      expect(requested()).toEqual([]);
    },
    TIMEOUT,
  );

  it(
    "fails for a global tool at a dist-tag or at a version without a tag",
    () => {
      const { env } = blood();
      const latest = run(project(), ["path", "blood@latest"], env);
      expect(latest.code).not.toBe(0);
      expect(latest.stdout).toBe("");
      expect(latest.stderr).toContain(
        "blood@latest is not an exact version, such as blood@1.2.3; a dist-tag applies only to npm packages",
      );

      const absent = run(project(), ["path", "blood@9.9.9"], env);
      expect(absent.code).not.toBe(0);
      expect(absent.stdout).toBe("");
      expect(absent.stderr).toContain("anomalyco/blood has no tag v9.9.9");
    },
    TIMEOUT,
  );
});
