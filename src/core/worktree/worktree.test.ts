import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";

import * as Server from "#rigging/core/server.ts";

import { parseWorktrees } from "./git.ts";
import * as Worktree from "./worktree.ts";

vi.mock("#rigging/core/server.ts", { spy: true });

const git = (directory: string, ...args: string[]) =>
  execFileSync("git", args, { cwd: directory, encoding: "utf8" }).trim();

const runEffect = <A, E>(
  effect: Effect.Effect<A, E, NodeServices.NodeServices>,
) => Effect.runPromiseExit(effect.pipe(Effect.provide(NodeServices.layer)));

const failureTag = (exit: Exit.Exit<unknown, { readonly _tag: string }>) =>
  Exit.isFailure(exit)
    ? Option.getOrUndefined(
        Option.map(Exit.findErrorOption(exit), (e) => e._tag),
      )
    : undefined;

let scratch: string;
let repo: string;

beforeEach(() => {
  scratch = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "worktree-test-")),
  );
  const origin = path.join(scratch, "origin.git");
  repo = path.join(scratch, "demo");
  git(scratch, "init", "--quiet", "--bare", "--initial-branch=main", origin);
  git(scratch, "clone", "--quiet", origin, repo);
  git(repo, "config", "user.email", "worktree@test");
  git(repo, "config", "user.name", "worktree");
  fs.writeFileSync(path.join(repo, "README.md"), "demo\n");
  git(repo, "add", ".");
  git(repo, "commit", "--quiet", "-m", "first");
  git(repo, "push", "--quiet", "origin", "main");
  git(repo, "remote", "set-head", "origin", "main");
  process.env.WT_ROOT = path.join(scratch, "worktrees");
});

afterEach(() => {
  delete process.env.WT_ROOT;
  fs.rmSync(scratch, { recursive: true, force: true });
});

const create = (words: string[], exact = false) =>
  runEffect(Worktree.create(repo, words, { from: Option.none(), exact }));

const remove = (target: string, force = false) =>
  runEffect(Worktree.remove(repo, Option.some(target), { force }));

const cli = (...args: string[]) =>
  spawnSync(
    process.execPath,
    [
      path.resolve(import.meta.dirname, "../../bin/rigging.ts"),
      "worktree",
      ...args,
    ],
    {
      cwd: repo,
      encoding: "utf8",
      env: { ...process.env, PATH: `${scratch}:${process.env.PATH ?? ""}` },
    },
  );

describe("rigging worktree", () => {
  it("warns on stderr when using cached refs but stays quiet without origin", () => {
    git(repo, "remote", "set-url", "origin", path.join(scratch, "missing"));
    const created = cli("new", "offline");
    expect(created.status, created.stderr).toBe(0);
    expect(created.stderr).toContain("fetch from origin failed");
    expect(JSON.parse(created.stdout)).toMatchObject({ base: "origin/main" });
    const removed = cli("remove", "offline");
    expect(removed.status, removed.stderr).toBe(0);
    expect(removed.stderr).toContain("fetch from origin failed");
    git(repo, "remote", "remove", "origin");
    const local = cli("new", "local");
    expect(local.status, local.stderr).toBe(0);
    expect(local.stderr).not.toContain("warning");
    expect(JSON.parse(local.stdout)).toMatchObject({ base: "main" });
  }, 30_000);

  it("preserves a conflicting file and identifies the share step", () => {
    fs.writeFileSync(path.join(repo, ".env"), "branch value");
    git(repo, "add", "-f", ".env");
    git(repo, "commit", "-qm", "branch config");
    git(repo, "branch", "other");
    git(repo, "rm", "-q", ".env");
    git(repo, "commit", "-qm", "untrack config");
    fs.writeFileSync(path.join(repo, ".env"), "local value");
    const failed = cli("new", "conflict", "--from", "other");
    expect(failed.status, failed.stderr).toBe(1);
    expect(JSON.parse(failed.stdout)).toMatchObject({
      error: {
        _tag: "SetupFailedError",
        step: "share",
        recovery: "rigging worktree init conflict",
      },
    });
    expect(
      fs.readFileSync(
        path.join(scratch, "worktrees", "demo", "conflict", ".env"),
        "utf8",
      ),
    ).toBe("branch value");
  }, 30_000);

  it("reports the retained checkout and resumes installation there", () => {
    fs.writeFileSync(path.join(repo, "package.json"), "{}");
    git(repo, "add", "package.json");
    git(repo, "commit", "-qm", "package");
    git(repo, "push", "-q", "origin", "main");
    const vp = path.join(scratch, "vp");
    fs.writeFileSync(vp, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    const failed = cli("new", "retry");
    const directory = path.join(scratch, "worktrees", "demo", "retry");
    expect(failed.status, failed.stderr).toBe(1);
    expect(JSON.parse(failed.stdout)).toMatchObject({
      worktree: 1,
      error: {
        _tag: "SetupFailedError",
        path: directory,
        branch: "retry",
        step: "vp install",
        recovery: "rigging worktree init retry",
      },
    });
    expect(failed.stderr).toContain("rigging worktree init retry");
    fs.writeFileSync(path.join(directory, "notes"), "keep");
    fs.writeFileSync(vp, "#!/bin/sh\nmkdir -p node_modules\n");
    const resumed = cli("init", "retry");
    expect(resumed.status, resumed.stderr).toBe(0);
    expect(JSON.parse(resumed.stdout)).toMatchObject({
      path: directory,
      steps: ["share", "vp install"],
    });
    expect(fs.readFileSync(path.join(directory, "notes"), "utf8")).toBe("keep");
  }, 30_000);

  it("only accepts a merged PR for the default branch and exact current tip", () => {
    git(repo, "push", "-q", "origin", "main:trunk");
    git(repo, "remote", "set-head", "origin", "trunk");
    const created = cli("new", "topic");
    expect(created.status, created.stderr).toBe(0);
    const directory = path.join(scratch, "worktrees", "demo", "topic");
    git(directory, "commit", "--allow-empty", "-qm", "work");
    const pr = (baseRefName: string) => {
      const headRefOid = git(directory, "rev-parse", "HEAD");
      fs.writeFileSync(
        path.join(scratch, "gh"),
        `#!/bin/sh
echo '${JSON.stringify([{ number: 7, baseRefName, headRefOid }])}'
`,
        { mode: 0o755 },
      );
    };
    pr("feature");
    expect(JSON.parse(cli("remove", "topic").stdout)).toMatchObject({
      error: { _tag: "UnlandedWorkError" },
    });
    pr("trunk");
    git(directory, "commit", "--allow-empty", "-qm", "later");
    expect(JSON.parse(cli("remove", "topic").stdout)).toMatchObject({
      error: { _tag: "UnlandedWorkError" },
    });
    pr("trunk");
    const removed = cli("remove", "topic");
    expect(removed.status, removed.stderr).toBe(0);
    expect(JSON.parse(removed.stdout)).toMatchObject({
      landed: "merged in PR #7",
    });
    expect(fs.existsSync(directory)).toBe(false);
  }, 30_000);
});

describe("parseWorktrees", () => {
  it("reads the main checkout, a branch and a detached HEAD", () => {
    const parsed = parseWorktrees(
      "worktree /r\nHEAD aaa\nbranch refs/heads/main\n\nworktree /w\nHEAD bbb\ndetached\n",
    );
    expect(parsed).toStrictEqual([
      { path: "/r", head: "aaa", branch: Option.some("main"), main: true },
      { path: "/w", head: "bbb", branch: Option.none(), main: false },
    ]);
  });
});

describe("new", () => {
  it("makes the worktree under the repo's folder, on a branch of the same name, from origin's default branch", async () => {
    const exit = await create(["Fix", "plan labels"]);
    expect(Exit.isSuccess(exit)).toBe(true);
    const created = Exit.isSuccess(exit) ? exit.value : undefined;
    expect(created?.path).toBe(
      path.join(scratch, "worktrees", "demo", "fix-plan-labels"),
    );
    expect(created?.base).toBe("origin/main");
    expect(git(created?.path ?? repo, "branch", "--show-current")).toBe(
      "fix-plan-labels",
    );
    expect(() =>
      git(repo, "config", "--get", "branch.fix-plan-labels.merge"),
    ).toThrow();
  }, 30_000);

  it("adds -2 to a taken name, and --exact refuses it", async () => {
    await create(["fix"]);
    const second = await create(["fix"]);
    expect(Exit.isSuccess(second) && second.value.branch).toBe("fix-2");
    expect(failureTag(await create(["fix"], true))).toBe("NameTakenError");
  }, 30_000);

  it("refuses words with no letter or digit", async () => {
    expect(failureTag(await create(["!!"]))).toBe("InvalidNameError");
  });
});

describe("remove", () => {
  it("finds a worktree by name from the main checkout, whatever the process's directory", async () => {
    await create(["by-name"]);
    const cwd = process.cwd();
    process.chdir(repo);
    try {
      const removed = await runEffect(
        Worktree.remove(repo, Option.some("by-name"), { force: false }),
      );
      expect(Exit.isSuccess(removed)).toBe(true);
    } finally {
      process.chdir(cwd);
    }
  }, 30_000);

  it("refuses a name no worktree has", async () => {
    expect(failureTag(await remove("nothing-here"))).toBe(
      "WorktreeNotFoundError",
    );
  });

  it("removes a worktree with no commits beyond the base, and its branch", async () => {
    const exit = await create(["empty"]);
    const worktree = Exit.isSuccess(exit) ? exit.value.path : "";
    const removed = await remove("empty");
    expect(Exit.isSuccess(removed)).toBe(true);
    expect(fs.existsSync(worktree)).toBe(false);
    expect(git(repo, "branch", "--list", "empty")).toBe("");
  }, 30_000);

  it("removes a branch whose commits reached the base", async () => {
    const exit = await create(["landed"]);
    const worktree = Exit.isSuccess(exit) ? exit.value.path : "";
    fs.writeFileSync(path.join(worktree, "a.txt"), "a\n");
    git(worktree, "add", ".");
    git(worktree, "commit", "--quiet", "-m", "a");
    git(worktree, "push", "--quiet", "origin", "HEAD:main");
    expect(Exit.isSuccess(await remove("landed"))).toBe(true);
  }, 30_000);

  it("refuses unlanded commits unless forced", async () => {
    const exit = await create(["unlanded"]);
    const worktree = Exit.isSuccess(exit) ? exit.value.path : "";
    fs.writeFileSync(path.join(worktree, "b.txt"), "b\n");
    git(worktree, "add", ".");
    git(worktree, "commit", "--quiet", "-m", "b");
    expect(failureTag(await remove("unlanded"))).toBe("UnlandedWorkError");
    expect(fs.existsSync(worktree)).toBe(true);
    expect(Exit.isSuccess(await remove("unlanded", true))).toBe(true);
    expect(fs.existsSync(worktree)).toBe(false);
  }, 30_000);

  it("refuses uncommitted changes, even forced", async () => {
    const exit = await create(["dirty"]);
    const worktree = Exit.isSuccess(exit) ? exit.value.path : "";
    fs.writeFileSync(path.join(worktree, "c.txt"), "c\n");
    expect(failureTag(await remove("dirty", true))).toBe(
      "UncommittedChangesError",
    );
    expect(fs.existsSync(worktree)).toBe(true);
  }, 30_000);

  it("never removes the main checkout", async () => {
    expect(failureTag(await remove(repo))).toBe("MainCheckoutError");
  });

  describe("teardown", () => {
    const appWithServer = async (name: string) => {
      const exit = await create([name]);
      if (Exit.isFailure(exit)) throw new Error("worktree creation failed");
      const directory = exit.value.path;
      const app = path.join(directory, "apps", "x");
      fs.mkdirSync(app, { recursive: true });
      vi.mocked(Server.stopAllServers).mockReturnValue(
        Effect.succeed([{ dir: app, name: "dev" }]),
      );
      return directory;
    };

    const failStop = () =>
      vi
        .mocked(Server.stopAllServers)
        .mockReturnValue(
          Effect.fail(new Server.InvalidServerRecordError({ path: "invalid" })),
        );

    afterEach(() => {
      vi.mocked(Server.stopAllServers).mockReset();
    });

    it("cleanup stops a nested server without touching dirty work or the branch", async () => {
      const directory = await appWithServer("keep");
      const file = path.join(directory, "notes");
      fs.writeFileSync(file, "in progress");
      const cleaned = await runEffect(
        Worktree.cleanup(path.join(directory, "apps"), Option.none()),
      );
      expect(Exit.isSuccess(cleaned) && cleaned.value).toStrictEqual({
        path: directory,
        steps: ["rigging server stop dev in apps/x"],
      });
      expect(fs.readFileSync(file, "utf8")).toBe("in progress");
      expect(git(directory, "branch", "--show-current")).toBe("keep");
      failStop();
      expect(
        failureTag(
          await runEffect(Worktree.cleanup(repo, Option.some("keep"))),
        ),
      ).toBe("InvalidServerRecordError");
    }, 30_000);

    it("cleanup refuses the main checkout", async () => {
      expect(
        failureTag(await runEffect(Worktree.cleanup(repo, Option.none()))),
      ).toBe("MainCheckoutError");
    });

    it("asks Rigging to stop the checkout before removal", async () => {
      const worktree = await appWithServer("teardown");
      const removed = await remove("teardown");
      expect(Exit.isSuccess(removed) && removed.value.steps).toStrictEqual([
        "rigging server stop dev in apps/x",
        "git worktree remove",
        "git branch -D",
      ]);
      expect(Server.stopAllServers).toHaveBeenCalledWith(worktree);
      expect(fs.existsSync(worktree)).toBe(false);
    }, 30_000);

    it("keeps the worktree and branch when a teardown step fails", async () => {
      const worktree = await appWithServer("held");
      failStop();
      expect(failureTag(await remove("held"))).toBe("InvalidServerRecordError");
      expect(fs.existsSync(worktree)).toBe(true);
      expect(git(repo, "branch", "--list", "held")).not.toBe("");
    }, 30_000);
  });

  it("finds the worktree a path inside it names", async () => {
    const exit = await create(["nested"]);
    const worktree = Exit.isSuccess(exit) ? exit.value.path : "";
    fs.mkdirSync(path.join(worktree, "sub"));
    const removed = await runEffect(
      Worktree.remove(path.join(worktree, "sub"), Option.none(), {
        force: false,
      }),
    );
    expect(Exit.isSuccess(removed)).toBe(true);
  }, 30_000);
});

describe("init", () => {
  const shareMain = () => {
    fs.writeFileSync(
      path.join(repo, ".gitignore"),
      ".env\n.env.*\n!.env.example\n",
    );
    fs.writeFileSync(path.join(repo, ".env.example"), "A=\n");
    git(repo, "add", ".");
    git(repo, "commit", "--quiet", "-m", "ignores");
    git(repo, "push", "--quiet", "origin", "main");
    fs.writeFileSync(path.join(repo, ".env"), "A=1\nB=2\n");
    fs.writeFileSync(path.join(repo, ".env.staging"), "S=1\n");
  };

  it("links untracked .env files, leaving tracked ones", async () => {
    shareMain();
    const exit = await create(["shared"]);
    const worktree = Exit.isSuccess(exit) ? exit.value.path : "";
    for (const name of [".env", ".env.staging"])
      expect(fs.readlinkSync(path.join(worktree, name))).toBe(
        path.join(repo, name),
      );
    expect(
      fs.lstatSync(path.join(worktree, ".env.example")).isSymbolicLink(),
    ).toBe(false);
    expect(git(worktree, "status", "--porcelain")).toBe("");
  }, 30_000);

  it("refuses a real file where a link belongs", async () => {
    shareMain();
    const exit = await create(["shadow"]);
    const worktree = Exit.isSuccess(exit) ? exit.value.path : "";
    fs.rmSync(path.join(worktree, ".env.staging"));
    fs.writeFileSync(path.join(worktree, ".env.staging"), "S=2\n");
    expect(
      failureTag(await runEffect(Worktree.init(worktree, Option.none()))),
    ).toBe("SharedPathError");
  }, 30_000);

  it("initializes a Git-created checkout, retries failures and skips unchanged installs", async () => {
    shareMain();
    const directory = path.join(scratch, "external");
    git(repo, "worktree", "add", "--quiet", "--detach", directory);
    const bin = path.join(scratch, "bin");
    fs.mkdirSync(bin);
    fs.writeFileSync(
      path.join(bin, "vp"),
      `#!/bin/sh
set -e
test -L .env
echo "$*" >> calls
test ! -f fail
mkdir -p node_modules
`,
      { mode: 0o755 },
    );
    const saved = process.env.PATH;
    process.env.PATH = `${bin}:${saved ?? ""}`;
    const init = async () => {
      const result = await runEffect(Worktree.init(directory, Option.none()));
      return Exit.isSuccess(result) ? result.value.steps : failureTag(result);
    };
    try {
      expect(await init()).toStrictEqual(["share"]);
      fs.writeFileSync(path.join(directory, "package.json"), "{}");
      expect(await init()).toStrictEqual(["share", "vp install"]);
      fs.writeFileSync(path.join(repo, ".env.local"), "B=2");
      expect(await init()).toStrictEqual(["share"]);
      expect(fs.readlinkSync(path.join(directory, ".env.local"))).toBe(
        path.join(repo, ".env.local"),
      );
      fs.writeFileSync(path.join(directory, "pnpm-lock.yaml"), "changed");
      fs.writeFileSync(path.join(directory, "fail"), "");
      expect(await init()).toBe("CommandFailedError");
      fs.unlinkSync(path.join(directory, "fail"));
      expect(await init()).toStrictEqual(["share", "vp install"]);
      fs.mkdirSync(path.join(directory, "app"));
      fs.writeFileSync(path.join(directory, "app/package.json"), "{}");
      expect(await init()).toStrictEqual(["share", "vp install"]);
      fs.rmSync(path.join(directory, "node_modules"), { recursive: true });
      expect(await init()).toStrictEqual(["share", "vp install"]);
      expect(fs.readFileSync(path.join(directory, "calls"), "utf8")).toBe(
        "install --frozen-lockfile\n".repeat(5),
      );
    } finally {
      process.env.PATH = saved;
    }
  }, 30_000);

  it("refuses the main checkout", async () => {
    expect(
      failureTag(await runEffect(Worktree.init(repo, Option.none()))),
    ).toBe("MainCheckoutError");
  });
});
