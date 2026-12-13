import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import * as Global from "./global.ts";

const ENTRY = path.resolve(import.meta.dirname, "../../bin/rigging.ts");
const TIMEOUT = 60_000;

let scratch: string;
let xdg: string;

const rigging = (cwd: string, ...args: string[]) => {
  const result = spawnSync("vpx", [ENTRY, "refs", ...args], {
    cwd,
    env: { ...process.env, XDG_CONFIG_HOME: xdg },
    encoding: "utf8",
  });
  return {
    code: result.status,
    stdout: result.stdout,
    output: `${result.stdout}${result.stderr}`,
  };
};

const tree = (directory: string): string[] =>
  fs
    .readdirSync(directory, { withFileTypes: true })
    .flatMap((entry) => {
      const file = path.join(directory, entry.name);
      return entry.isDirectory() ? [file, ...tree(file)] : [file];
    })
    .toSorted();

const saveSettings = (settings: unknown) => {
  fs.mkdirSync(path.join(xdg, "rigging"), { recursive: true });
  fs.writeFileSync(
    path.join(xdg, "rigging", "refs.json"),
    JSON.stringify(settings),
  );
};

beforeEach(() => {
  scratch = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "rigging-refs-")),
  );
  xdg = path.join(scratch, "xdg");
});

afterEach(() => {
  fs.rmSync(scratch, { recursive: true, force: true });
});

describe("rigging refs usage", () => {
  it(
    "shows usage and writes nothing for a group without a subcommand",
    () => {
      for (const args of [[], ["sync"], ["status"]]) {
        const shown = rigging(scratch, ...args);
        expect(shown.code, args.join(" ")).toBe(0);
        expect(shown.stdout, args.join(" ")).toContain("SUBCOMMANDS");
      }
      expect(tree(scratch)).toEqual([]);
    },
    TIMEOUT,
  );

  it(
    "exits 2 with usage when global gets neither a name nor --all, or both",
    () => {
      const directory = path.join(scratch, "global");
      for (const verb of ["sync", "status"]) {
        const neither = rigging(
          scratch,
          verb,
          "global",
          "--directory",
          directory,
        );
        expect(neither.code).toBe(2);
        expect(neither.output).toContain("USAGE");
        expect(neither.output).toContain("Pass a reference name or --all");

        const both = rigging(
          scratch,
          verb,
          "global",
          "vite",
          "--all",
          "--directory",
          directory,
        );
        expect(both.code).toBe(2);
        expect(both.output).toContain(
          "Pass a reference name or --all, not both",
        );
      }
      expect(tree(scratch)).toEqual([]);
    },
    TIMEOUT,
  );
});

describe("rigging refs global directory", () => {
  it(
    "fails naming the flag and the settings file when neither is given",
    () => {
      const missing = rigging(scratch, "status", "global", "vite");
      expect(missing.code).toBe(1);
      expect(missing.output).toContain("--directory");
      expect(missing.output).toContain(path.join(xdg, "rigging", "refs.json"));
    },
    TIMEOUT,
  );

  it(
    "reads the saved directory, and --directory overrides it",
    () => {
      const saved = path.join(scratch, "saved");
      fs.mkdirSync(path.join(saved, "vite"), { recursive: true });
      fs.writeFileSync(path.join(saved, "vite", ".ref.json"), "{}");
      saveSettings({ directory: saved });
      expect(rigging(scratch, "status", "global", "vite").stdout).toBe(
        `vite: present (${path.join(saved, "vite")})\n`,
      );

      const flagged = path.join(scratch, "flagged");
      expect(
        rigging(scratch, "status", "global", "vite", "--directory", flagged)
          .stdout,
      ).toBe(`vite: missing (${path.join(flagged, "vite")})\n`);
    },
    TIMEOUT,
  );

  it(
    "rejects a saved directory that is not absolute",
    () => {
      saveSettings({ directory: "refs" });
      const rejected = rigging(scratch, "status", "global", "vite");
      expect(rejected.code).toBe(1);
      expect(rejected.output).toContain("must be an absolute path");
    },
    TIMEOUT,
  );
});

describe("rigging refs status global", () => {
  it(
    "reports every reference's presence and writes nothing",
    () => {
      const directory = path.join(scratch, "global");
      fs.mkdirSync(path.join(directory, "t3code"), { recursive: true });
      fs.writeFileSync(path.join(directory, "t3code", ".ref.json"), "{}");
      fs.mkdirSync(path.join(directory, "vite"), { recursive: true });
      fs.symlinkSync(
        path.join(directory, "t3code"),
        path.join(directory, "hledger"),
      );
      saveSettings({ directory });
      const before = tree(scratch);

      const all = rigging(scratch, "status", "global", "--all");
      expect(all.code).toBe(0);
      expect(all.stdout.trimEnd().split("\n")).toEqual(
        Global.names.map(
          (name) =>
            `${name}: ${
              name === "t3code"
                ? "present"
                : name === "vite"
                  ? "present, unmanaged (has no .ref.json, so rigging did not make it; sync refuses to replace it)"
                  : name === "hledger"
                    ? "present, unmanaged (is a symlink; sync refuses to replace it)"
                    : "missing"
            } (${path.join(directory, name)})`,
        ),
      );
      expect(tree(scratch)).toEqual(before);
    },
    TIMEOUT,
  );
});

describe("rigging refs sync global --all", () => {
  it(
    "attempts every reference, reports each failure, and leaves folders it did not make",
    () => {
      const directory = path.join(scratch, "global");
      for (const name of Global.names) {
        fs.mkdirSync(path.join(directory, name), { recursive: true });
        fs.writeFileSync(path.join(directory, name, "notes.md"), "mine\n");
      }
      fs.mkdirSync(path.join(directory, "cursor-plugins", ".git"));
      fs.writeFileSync(
        path.join(directory, "cursor-plugins", ".ref.json"),
        "{}",
      );
      const before = tree(scratch);

      const synced = rigging(
        scratch,
        "sync",
        "global",
        "--all",
        "--directory",
        directory,
      );
      expect(synced.code).toBe(1);
      expect(synced.output).toContain(
        `Synced 0 of ${String(Global.names.length)}: none`,
      );
      expect(synced.output).toContain(`Failed ${String(Global.names.length)}:`);
      for (const name of Global.names)
        expect(synced.output).toMatch(new RegExp(`^ {2}${name}: \\S`, "mu"));
      expect(synced.output).toContain(
        `  cloudflare-docs: ${path.join(directory, "cloudflare-docs")} has no .ref.json, so rigging did not make it; refusing to replace it. Move it aside, then sync again`,
      );
      expect(synced.output).toContain(
        `  cursor-plugins: ${path.join(directory, "cursor-plugins")} is a Git checkout; refusing to replace it`,
      );
      expect(tree(scratch)).toEqual(before);
    },
    TIMEOUT,
  );
});

const SNAPSHOT = {
  effect: { repository: "Effect-TS/effect", version: "4.1.4" },
  xstate: { repository: "statelyai/xstate", version: "5.20.0" },
} as const;

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
    encoding: "utf8",
  });

const pin = (root: string, effect: string) => {
  fs.writeFileSync(
    path.join(root, "package.json"),
    JSON.stringify({
      name: "app",
      dependencies: { effect, xstate: SNAPSHOT.xstate.version },
    }),
  );
};

const snapshot = (refs: string, name: keyof typeof SNAPSHOT) => {
  fs.mkdirSync(path.join(refs, name), { recursive: true });
  fs.writeFileSync(
    path.join(refs, name, ".ref.json"),
    JSON.stringify({
      ...SNAPSHOT[name],
      commit: "0".repeat(40),
      fetchedAt: "2026-01-01T00:00:00.000Z",
    }),
  );
};

describe("rigging refs project", () => {
  let checkout: string;
  let refs: string;

  beforeEach(() => {
    checkout = path.join(scratch, "app");
    refs = path.join(checkout, "refs");
    fs.mkdirSync(checkout);
    git(checkout, "init", "-q");
    pin(checkout, SNAPSHOT.effect.version);
    git(checkout, "add", "package.json");
    git(checkout, "commit", "-qm", "init");
  });

  it(
    "reports and reuses snapshots matching the pins, from the project or with -p",
    () => {
      snapshot(refs, "effect");
      snapshot(refs, "xstate");
      const ok = [
        `effect: ok; have 4.1.4, want 4.1.4; commit ${"0".repeat(40)}`,
        `xstate: ok; have 5.20.0, want 5.20.0; commit ${"0".repeat(40)}`,
      ];

      const synced = rigging(checkout, "sync", "project");
      expect(synced.code).toBe(0);
      expect(synced.stdout).toBe(`${ok.join("\n")}\n`);
      expect(fs.readFileSync(path.join(checkout, ".gitignore"), "utf8")).toBe(
        "/refs\n",
      );

      expect(rigging(checkout, "status", "project").stdout).toBe(
        `${ok.join("\n")}\n`,
      );
      expect(rigging(checkout, "status", "project", "effect").stdout).toBe(
        `${ok[0] ?? ""}\n`,
      );
      expect(
        rigging(scratch, "status", "project", "xstate", "-p", checkout).stdout,
      ).toBe(`${ok[1] ?? ""}\n`);
      expect(
        rigging(scratch, "sync", "project", "effect", "--project", checkout)
          .stdout,
      ).toBe(`${ok[0] ?? ""}\n`);
    },
    TIMEOUT,
  );

  it(
    "reports and reuses snapshots on a Git without worktree list -z, as before 2.36",
    () => {
      snapshot(refs, "effect");
      const bin = path.join(scratch, "bin");
      fs.mkdirSync(bin);
      const realGit = execFileSync("which", ["git"], {
        encoding: "utf8",
      }).trim();
      fs.writeFileSync(
        path.join(bin, "git"),
        `#!/bin/sh\ncase "$*" in *"worktree list"*-z*) echo "error: unknown switch \\\`z'" >&2; exit 129;; esac\nexec ${realGit} "$@"\n`,
        { mode: 0o755 },
      );
      const ok = `effect: ok; have 4.1.4, want 4.1.4; commit ${"0".repeat(40)}\n`;
      for (const verb of ["status", "sync"]) {
        const result = spawnSync(
          "vpx",
          [ENTRY, "refs", verb, "project", "effect"],
          {
            cwd: checkout,
            env: {
              ...process.env,
              XDG_CONFIG_HOME: xdg,
              PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
            },
            encoding: "utf8",
          },
        );
        expect(`${result.stdout}${result.stderr}`, verb).toBe(ok);
        expect(result.status, verb).toBe(0);
      }
    },
    TIMEOUT,
  );

  it(
    "reports a snapshot behind its pin as stale",
    () => {
      snapshot(refs, "effect");
      pin(checkout, "4.1.5");
      expect(rigging(checkout, "status", "project", "effect").stdout).toBe(
        `effect: stale; have 4.1.4, want 4.1.5; commit ${"0".repeat(40)}\n`,
      );
    },
    TIMEOUT,
  );

  it(
    "refuses to replace an unmanaged refs directory and leaves it untouched",
    () => {
      fs.mkdirSync(path.join(refs, "effect"), { recursive: true });
      fs.writeFileSync(path.join(refs, "effect", "notes.md"), "mine");

      const refused = rigging(checkout, "sync", "project", "effect");
      expect(refused.code).toBe(1);
      expect(refused.output).toContain(
        `${path.join(refs, "effect")} is unmanaged; refusing to replace it`,
      );
      expect(tree(path.join(refs, "effect"))).toEqual([
        path.join(refs, "effect", "notes.md"),
      ]);
    },
    TIMEOUT,
  );

  it(
    "links a worktree's refs to the main checkout's",
    () => {
      snapshot(refs, "effect");
      snapshot(refs, "xstate");
      const worktree = path.join(scratch, "worktree");
      git(checkout, "worktree", "add", "-q", worktree);

      const synced = rigging(worktree, "sync", "project");
      expect(synced.code).toBe(0);
      expect(synced.stdout).toContain("effect: ok");
      expect(fs.readlinkSync(path.join(worktree, "refs"))).toBe(refs);
      expect(
        fs
          .readFileSync(path.join(checkout, ".git", "info", "exclude"), "utf8")
          .split("\n"),
      ).toContain("/refs");
    },
    TIMEOUT,
  );

  it(
    "refuses a bare repository's worktrees, which have no main checkout",
    () => {
      const layout = path.join(scratch, "layout");
      fs.mkdirSync(layout);
      git(
        scratch,
        "clone",
        "-q",
        "--bare",
        checkout,
        path.join(layout, ".bare"),
      );
      const worktree = path.join(layout, "main");
      git(path.join(layout, ".bare"), "worktree", "add", "-q", worktree);
      const before = tree(layout);

      const refused = rigging(worktree, "sync", "project", "effect");
      expect(refused.code).toBe(1);
      expect(refused.output).toContain(
        `${worktree} belongs to a bare repository, which has no main checkout to hold refs/`,
      );
      expect(tree(layout)).toEqual(before);
    },
    TIMEOUT,
  );

  it(
    "refuses to replace a snapshot another worktree still pins, skipping unreadable pins",
    () => {
      snapshot(refs, "effect");
      const loose = path.join(scratch, "loose");
      git(checkout, "worktree", "add", "-q", loose);
      pin(loose, "^4.0.0");
      const user = path.join(scratch, "user");
      git(checkout, "worktree", "add", "-q", user);
      pin(checkout, "4.1.6");

      const refused = rigging(checkout, "sync", "project", "effect");
      expect(refused.code).toBe(1);
      expect(refused.output).toContain(
        `${user} pins effect 4.1.4; refusing to replace the shared snapshot it uses`,
      );
      expect(refused.output).not.toContain("exact version pin");
    },
    TIMEOUT,
  );

  it(
    "keeps a submodule's refs in the submodule, not in the superproject's .git",
    () => {
      const superproject = path.join(scratch, "super");
      fs.mkdirSync(superproject);
      git(superproject, "init", "-q");
      git(
        superproject,
        "-c",
        "protocol.file.allow=always",
        "submodule",
        "add",
        "-q",
        checkout,
        "app",
      );
      const submodule = path.join(superproject, "app");
      snapshot(path.join(submodule, "refs"), "effect");

      const synced = rigging(submodule, "sync", "project", "effect");
      expect(synced.code).toBe(0);
      expect(synced.stdout).toContain("effect: ok");
      expect(fs.lstatSync(path.join(submodule, "refs")).isDirectory()).toBe(
        true,
      );
      expect(
        fs.existsSync(path.join(superproject, ".git", "modules", "refs")),
      ).toBe(false);

      const worktree = path.join(scratch, "submodule-worktree");
      git(submodule, "worktree", "add", "-q", worktree);
      expect(rigging(worktree, "sync", "project", "effect").code).toBe(0);
      expect(fs.readlinkSync(path.join(worktree, "refs"))).toBe(
        path.join(submodule, "refs"),
      );
    },
    TIMEOUT,
  );

  it(
    "reports a range pin and an unmanaged folder on their own lines",
    () => {
      fs.writeFileSync(
        path.join(checkout, "package.json"),
        JSON.stringify({
          name: "app",
          dependencies: { effect: "4.1.4", xstate: "^5.0.0" },
        }),
      );
      fs.mkdirSync(path.join(refs, "effect"), { recursive: true });

      const status = rigging(checkout, "status", "project");
      expect(status.code).toBe(0);
      expect(status.stdout).toBe(
        [
          "effect: present, unmanaged (no .ref.json; sync refuses to replace it); want 4.1.4",
          `xstate: ${path.join(checkout, "package.json")}: xstate must have an exact version pin`,
          "",
        ].join("\n"),
      );
    },
    TIMEOUT,
  );

  it(
    "creates nothing on status",
    () => {
      const before = tree(scratch);
      const status = rigging(checkout, "status", "project");
      expect(status.code).toBe(0);
      expect(status.stdout).toBe(
        "effect: missing; want 4.1.4\nxstate: missing; want 5.20.0\n",
      );
      expect(tree(scratch)).toEqual(before);
    },
    TIMEOUT,
  );
});
