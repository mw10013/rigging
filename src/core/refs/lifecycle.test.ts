import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

const ENTRY = path.resolve(import.meta.dirname, "../../bin/rigging.ts");
const TIMEOUT = 60_000;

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

const CURL_WAITING_FOR_GO = `#!/bin/sh
out=""
while [ $# -gt 0 ]; do
  if [ "$1" = "-o" ]; then out=$2; shift; fi
  shift
done
echo $PPID > "$FAKE_CURL_STATE/started.tmp"
mv "$FAKE_CURL_STATE/started.tmp" "$FAKE_CURL_STATE/started"
while [ ! -e "$FAKE_CURL_STATE/go" ]; do
  kill -0 $PPID 2>/dev/null || exit 1
  [ -d "$FAKE_CURL_STATE" ] || exit 1
  sleep 0.05
done
cp "$FAKE_CURL_STATE/source.tar.gz" "$out"
`;

let scratch: string;
let state: string;
let bin: string;

beforeEach(() => {
  scratch = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "refs-lifecycle-")),
  );
  state = path.join(scratch, "curl");
  bin = path.join(scratch, "bin");
  fs.mkdirSync(state);
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "curl"), CURL_WAITING_FOR_GO, {
    mode: 0o755,
  });
  const source = path.join(scratch, "archive", "effect-0000000");
  fs.mkdirSync(source, { recursive: true });
  fs.writeFileSync(path.join(source, "README.md"), "upstream\n");
  execFileSync("tar", [
    "-czf",
    path.join(state, "source.tar.gz"),
    "-C",
    path.join(scratch, "archive"),
    "effect-0000000",
  ]);
  const upstream = path.join(scratch, "upstream", "Effect-TS", "effect.git");
  const work = path.join(scratch, "upstream-work");
  fs.mkdirSync(work, { recursive: true });
  git(work, "init", "-q", "-b", "main");
  git(work, "commit", "-q", "--allow-empty", "-m", "release");
  git(work, "tag", "effect@4.1.4");
  git(scratch, "clone", "-q", "--bare", work, upstream);
});

const children: ChildProcess[] = [];

afterEach(() => {
  for (const child of children.splice(0)) child.kill("SIGKILL");
  fs.rmSync(scratch, { recursive: true, force: true });
});

interface Run {
  readonly child: ChildProcess;
  readonly done: Promise<{ code: number | null; output: string }>;
}

const start = (cwd: string, ...args: string[]): Run => {
  const child = spawn("vpx", [ENTRY, "refs", ...args], {
    cwd,
    env: {
      ...process.env,
      ...GIT_ENV,
      PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
      FAKE_CURL_STATE: state,
      XDG_CONFIG_HOME: path.join(scratch, "xdg"),
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: `url.file://${path.join(scratch, "upstream")}/.insteadOf`,
      GIT_CONFIG_VALUE_0: "https://github.com/",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.push(child);
  let output = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    output += chunk;
  });
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    output += chunk;
  });
  return {
    child,
    done: new Promise((resolve, reject) => {
      child.on("error", reject);
      child.on("close", (code) => {
        resolve({ code, output });
      });
    }),
  };
};

const rigging = (cwd: string, ...args: string[]) => {
  fs.writeFileSync(path.join(state, "go"), "");
  return start(cwd, ...args).done;
};

const syncPidInCurl = async () => {
  const started = path.join(state, "started");
  for (let waited = 0; waited < TIMEOUT; waited += 50) {
    if (fs.existsSync(started))
      return Number(fs.readFileSync(started, "utf8").trim());
    await sleep(50);
  }
  throw new Error("the sync never reached curl");
};

const crashWhileDownloading = async (cwd: string, ...args: string[]) => {
  const run = start(cwd, ...args);
  process.kill(await syncPidInCurl(), "SIGKILL");
  await run.done;
  fs.rmSync(path.join(state, "started"));
};

const project = () => {
  const checkout = path.join(scratch, "app");
  fs.mkdirSync(checkout);
  git(checkout, "init", "-q", "-b", "main");
  fs.writeFileSync(
    path.join(checkout, "package.json"),
    JSON.stringify({ name: "app", dependencies: { effect: "4.1.4" } }),
  );
  git(checkout, "add", "package.json");
  git(checkout, "commit", "-qm", "init");
  return checkout;
};

const staging = (directory: string) =>
  fs
    .readdirSync(directory)
    .filter((entry) => /^\.[a-z-]+-[A-Za-z0-9]{6}$/u.test(entry));

describe("a project sync killed while it downloads", () => {
  it(
    "does not stop the next sync from taking the lock",
    async () => {
      const checkout = project();
      await crashWhileDownloading(checkout, "sync", "project", "effect");

      const next = await rigging(checkout, "sync", "project", "effect");
      expect(next.output).toContain("effect: ok; have 4.1.4, want 4.1.4");
      expect(next.code).toBe(0);
    },
    TIMEOUT,
  );

  it(
    "leaves no staging folder once the next sync has run",
    async () => {
      const checkout = project();
      await crashWhileDownloading(checkout, "sync", "project", "effect");
      expect(staging(path.join(checkout, "refs"))).toHaveLength(1);

      await rigging(checkout, "sync", "project", "effect");
      expect(staging(path.join(checkout, "refs"))).toEqual([]);
    },
    TIMEOUT,
  );
});

describe("a project sync started while another downloads", () => {
  it(
    "fails naming the running sync, and leaves its staging alone",
    async () => {
      const checkout = project();
      const first = start(checkout, "sync", "project", "effect");
      const pid = await syncPidInCurl();
      const refs = path.join(checkout, "refs");
      const staged = staging(refs);

      const second = await start(checkout, "sync", "project", "effect").done;
      expect(second.code).toBe(1);
      expect(second.output).toContain(
        `Another sync is running in ${refs}: process ${String(pid)} on ${os.hostname()}. Try again when it finishes, or if it is not a sync, remove ${path.join(refs, `.sync-lock.${String(pid)}.${os.hostname()}`)}.`,
      );
      expect(staging(refs)).toEqual(staged);

      fs.writeFileSync(path.join(state, "go"), "");
      const result = await first.done;
      expect(result.code).toBe(0);
      expect(result.output).toContain("effect: ok; have 4.1.4, want 4.1.4");
      expect(
        fs.readdirSync(refs).filter((entry) => entry.startsWith(".")),
      ).toEqual([]);
    },
    TIMEOUT,
  );
});

describe("a global sync killed while it downloads", () => {
  it(
    "leaves no staging folder once the next sync has run",
    async () => {
      const directory = path.join(scratch, "global");
      const args = [
        "sync",
        "global",
        "cloudflare-docs",
        "--directory",
        directory,
      ];
      await crashWhileDownloading(scratch, ...args);
      expect(staging(directory)).toHaveLength(1);

      const next = await rigging(scratch, ...args);
      expect(next.code).toBe(0);
      expect(staging(directory)).toEqual([]);
    },
    TIMEOUT,
  );
});

describe("a folder made at refs/<name> while a project sync downloads", () => {
  it(
    "survives the sync",
    async () => {
      const checkout = project();
      const run = start(checkout, "sync", "project", "effect");
      await syncPidInCurl();
      const mine = path.join(checkout, "refs", "effect");
      fs.mkdirSync(mine);
      fs.writeFileSync(path.join(mine, "notes.md"), "mine\n");
      fs.writeFileSync(path.join(state, "go"), "");
      const result = await run.done;

      expect(fs.readFileSync(path.join(mine, "notes.md"), "utf8")).toBe(
        "mine\n",
      );
      expect(result.code).toBe(1);
      expect(result.output).toContain(
        `${mine} appeared during the sync without .ref.json, so it was left alone`,
      );
      expect(staging(path.join(checkout, "refs"))).toEqual([]);
    },
    TIMEOUT,
  );
});

describe("a linked worktree of a --separate-git-dir checkout", () => {
  it(
    "keeps refs out of the Git directory",
    async () => {
      const main = path.join(scratch, "separate");
      const gitDir = path.join(scratch, "separate.git");
      fs.mkdirSync(main);
      git(main, "init", "-q", "-b", "main", "--separate-git-dir", gitDir);
      fs.writeFileSync(
        path.join(main, "package.json"),
        JSON.stringify({ name: "app", dependencies: { effect: "4.1.4" } }),
      );
      git(main, "add", "package.json");
      git(main, "commit", "-qm", "init");
      const worktree = path.join(scratch, "linked");
      git(main, "worktree", "add", "-q", worktree);
      const before = fs.readdirSync(path.join(gitDir, "refs")).toSorted();

      const result = await rigging(worktree, "sync", "project", "effect");

      expect(fs.readdirSync(path.join(gitDir, "refs")).toSorted()).toEqual(
        before,
      );
      expect(fs.existsSync(path.join(worktree, "refs"))).toBe(false);
      expect(result.code).toBe(1);
      expect(result.output).toContain(
        `${worktree} is a linked worktree of a repository whose Git directory, ${gitDir}, lives apart from its main checkout`,
      );
    },
    TIMEOUT,
  );
});
