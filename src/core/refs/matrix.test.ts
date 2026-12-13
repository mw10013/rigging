import { execFileSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { describe, it } from "vite-plus/test";

const ENTRY = path.resolve(import.meta.dirname, "../../bin/rigging.ts");
const TIMEOUT = 60_000;
const WANT = "4.1.4";
const STALE = "4.1.3";

const GIT_ENV = {
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "test",
  GIT_COMMITTER_EMAIL: "test@example.com",
};

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, {
    cwd,
    env: { ...process.env, ...GIT_ENV },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });

const manifest = (effect: string, xstate = "5.20.0") =>
  JSON.stringify({ name: "app", dependencies: { effect, xstate } });

const repository = (directory: string, ...init: string[]) => {
  fs.mkdirSync(directory, { recursive: true });
  git(directory, "init", "-q", "-b", "main", ...init);
  fs.writeFileSync(path.join(directory, "package.json"), manifest(WANT));
  git(directory, "add", "package.json");
  git(directory, "commit", "-qm", "init");
  return directory;
};

const submodule = (scratch: string) => {
  const source = repository(path.join(scratch, "source"));
  const superproject = path.join(scratch, "super");
  fs.mkdirSync(superproject);
  git(superproject, "init", "-q", "-b", "main");
  git(
    superproject,
    "-c",
    "protocol.file.allow=always",
    "submodule",
    "add",
    "-q",
    source,
    "app",
  );
  return path.join(superproject, "app");
};

const separate = (scratch: string) => {
  const directory = path.join(scratch, "separate");
  fs.mkdirSync(directory);
  git(
    directory,
    "init",
    "-q",
    "-b",
    "main",
    "--separate-git-dir",
    path.join(scratch, "separate.git"),
  );
  fs.writeFileSync(path.join(directory, "package.json"), manifest(WANT));
  git(directory, "add", "package.json");
  git(directory, "commit", "-qm", "init");
  return directory;
};

const linked = (main: string, worktree: string) => {
  git(main, "worktree", "add", "-q", worktree);
  return worktree;
};

interface Layout {
  readonly target: string;
  readonly refs: string;
}

const mainLayout = (scratch: string): Layout => {
  const main = repository(path.join(scratch, "app"));
  return { target: main, refs: path.join(main, "refs") };
};

const layouts: Record<string, (scratch: string) => Layout> = {
  main: mainLayout,
  linked: (scratch) => {
    const main = repository(path.join(scratch, "app"));
    return {
      target: linked(main, path.join(scratch, "linked")),
      refs: path.join(main, "refs"),
    };
  },
  submodule: (scratch) => {
    const main = submodule(scratch);
    return { target: main, refs: path.join(main, "refs") };
  },
  "submodule-linked": (scratch) => {
    const main = submodule(scratch);
    return {
      target: linked(main, path.join(scratch, "submodule-linked")),
      refs: path.join(main, "refs"),
    };
  },
  "bare-linked": (scratch) => {
    const source = repository(path.join(scratch, "source"));
    const bare = path.join(scratch, "layout", ".bare");
    git(scratch, "clone", "-q", "--bare", source, bare);
    const target = linked(bare, path.join(scratch, "layout", "main"));
    return { target, refs: path.join(target, "refs") };
  },
  separate: (scratch) => {
    const main = separate(scratch);
    return { target: main, refs: path.join(main, "refs") };
  },
  "separate-linked": (scratch) => {
    const main = separate(scratch);
    return {
      target: linked(main, path.join(scratch, "separate-linked")),
      refs: path.join(main, "refs"),
    };
  },
};

const writeSnapshot = (
  refs: string,
  name: string,
  repository: string,
  version: string,
) => {
  fs.mkdirSync(path.join(refs, name), { recursive: true });
  fs.writeFileSync(
    path.join(refs, name, ".ref.json"),
    JSON.stringify({
      repository,
      version,
      commit: "0".repeat(40),
      fetchedAt: "2026-01-01T00:00:00.000Z",
    }),
  );
};

const unmanaged = (refs: string, name: string) => {
  fs.mkdirSync(path.join(refs, name), { recursive: true });
  fs.writeFileSync(path.join(refs, name, "notes.md"), "mine\n");
};

const effectStates = {
  missing: () => undefined,
  unmanaged: (refs) => {
    unmanaged(refs, "effect");
  },
  current: (refs) => {
    writeSnapshot(refs, "effect", "Effect-TS/effect", WANT);
  },
  stale: (refs) => {
    writeSnapshot(refs, "effect", "Effect-TS/effect", STALE);
  },
  "other-repository": (refs) => {
    writeSnapshot(refs, "effect", "someone/effect", WANT);
  },
} satisfies Record<string, (refs: string) => void>;

const xstateStates = {
  current: (refs) => {
    writeSnapshot(refs, "xstate", "statelyai/xstate", "5.20.0");
  },
  missing: () => undefined,
  unmanaged: (refs) => {
    unmanaged(refs, "xstate");
  },
  "range-pin": (refs, root) => {
    writeSnapshot(refs, "xstate", "statelyai/xstate", "5.20.0");
    fs.writeFileSync(path.join(root, "package.json"), manifest(WANT, "^5.0.0"));
  },
} satisfies Record<string, (refs: string, root: string) => void>;

const isGitDirectory = (name: string) =>
  name === ".git" || name === ".bare" || name.endsWith(".git");

const GIT_OWN_REFS = /(?:^|\/)refs\/(?:heads|tags|remotes)(?:\/|$)/u;

// Inside a Git directory only what rigging could have written is kept:
// info/exclude lines and anything under refs/ that Git did not make.
const keptInGit = (shown: string) =>
  /\/refs\/./u.test(shown) && !GIT_OWN_REFS.test(shown);

const contents = (file: string, inGit: boolean) => {
  const text = fs.readFileSync(file, "utf8");
  return inGit
    ? text
        .split("\n")
        .filter((line) => !line.startsWith("#"))
        .join("\n")
    : text;
};

const tree = (scratch: string, directory: string, inGit = false): string[] =>
  fs
    .readdirSync(directory, { withFileTypes: true })
    .toSorted((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .flatMap((entry) => {
      const file = path.join(directory, entry.name);
      const shown = path.relative(scratch, file);
      const kept = !inGit || keptInGit(shown);
      if (entry.isSymbolicLink())
        return kept ? [`${shown} -> ${fs.readlinkSync(file)}`] : [];
      if (entry.isDirectory()) {
        const git = inGit || isGitDirectory(entry.name);
        return [
          ...(kept && !isGitDirectory(entry.name) ? [`${shown}/`] : []),
          ...tree(scratch, file, git),
        ];
      }
      return kept || shown.endsWith(path.join("info", "exclude"))
        ? [`${shown}: ${JSON.stringify(contents(file, inGit))}`]
        : [];
    });

const run = (cwd: string, scratch: string, args: readonly string[]) =>
  new Promise<{ code: number | null; stdout: string; stderr: string }>(
    (resolve, reject) => {
      const child = spawn("vpx", [ENTRY, "refs", ...args], {
        cwd,
        env: {
          ...process.env,
          ...GIT_ENV,
          XDG_CONFIG_HOME: path.join(scratch, "xdg"),
          GIT_CONFIG_COUNT: "1",
          GIT_CONFIG_KEY_0: "url.file:///nonexistent/.insteadOf",
          GIT_CONFIG_VALUE_0: "https://github.com/",
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
        stdout += chunk;
      });
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
        stderr += chunk;
      });
      child.on("error", reject);
      child.on("close", (code) => {
        resolve({ code, stdout, stderr });
      });
    },
  );

const normalize = (scratch: string, raw: string, text: string) =>
  text
    .replaceAll(scratch, "<tmp>")
    .replaceAll(raw, "<tmp>")
    .replaceAll(
      /\.(?<name>effect|xstate)-[A-Za-z0-9]+/gu,
      ".$<name>-<staging>",
    );

const record = async (
  setup: (scratch: string) => Layout,
  args: readonly string[],
) => {
  const raw = fs.mkdtempSync(path.join(os.tmpdir(), "refs-matrix-"));
  const scratch = fs.realpathSync(raw);
  try {
    const layout = setup(scratch);
    const result = await run(layout.target, scratch, args);
    return {
      command: `refs ${args.join(" ")}`,
      cwd: normalize(scratch, raw, layout.target),
      code: result.code,
      stdout: normalize(scratch, raw, result.stdout),
      stderr: normalize(scratch, raw, result.stderr),
      tree: tree(scratch, scratch).map((line) => normalize(scratch, raw, line)),
    };
  } finally {
    fs.rmSync(raw, { recursive: true, force: true });
  }
};

const VERBS = ["status", "sync"] as const;

describe.concurrent("refs project matrix", () => {
  for (const [layoutName, layout] of Object.entries(layouts))
    for (const [stateName, state] of Object.entries(effectStates))
      for (const verb of VERBS)
        it(
          `${layoutName} / effect ${stateName} / ${verb} project effect`,
          async ({ expect }) => {
            expect(
              await record(
                (scratch) => {
                  const built = layout(scratch);
                  state(built.refs);
                  return built;
                },
                [verb, "project", "effect"],
              ),
            ).toMatchSnapshot();
          },
          TIMEOUT,
        );

  for (const stateName of ["current", "stale"] as const)
    for (const other of ["none", STALE, WANT, "^4.0.0"])
      for (const verb of VERBS)
        it(
          `main / effect ${stateName} / other worktree pins ${other} / ${verb} project effect`,
          async ({ expect }) => {
            expect(
              await record(
                (scratch) => {
                  const built = mainLayout(scratch);
                  effectStates[stateName](built.refs);
                  if (other !== "none") {
                    const worktree = linked(
                      built.target,
                      path.join(scratch, "other"),
                    );
                    fs.writeFileSync(
                      path.join(worktree, "package.json"),
                      manifest(other),
                    );
                  }
                  return built;
                },
                [verb, "project", "effect"],
              ),
            ).toMatchSnapshot();
          },
          TIMEOUT,
        );

  for (const [effectName, xstateName] of [
    ["current", "current"],
    ["unmanaged", "current"],
    ["current", "missing"],
    ["stale", "unmanaged"],
    ["current", "range-pin"],
  ] as const)
    for (const verb of VERBS)
      it(
        `main / effect ${effectName}, xstate ${xstateName} / ${verb} project`,
        async ({ expect }) => {
          expect(
            await record(
              (scratch) => {
                const built = mainLayout(scratch);
                effectStates[effectName](built.refs);
                xstateStates[xstateName](built.refs, built.target);
                return built;
              },
              [verb, "project"],
            ),
          ).toMatchSnapshot();
        },
        TIMEOUT,
      );
});
