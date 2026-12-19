import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, describe, expect, it } from "vite-plus/test";

import { app, NoAppError } from "./app.ts";

const scratch = fs.realpathSync(
  fs.mkdtempSync(path.join(os.tmpdir(), "rigging-app-")),
);
afterAll(() => {
  fs.rmSync(scratch, { recursive: true, force: true });
});

const manifest = (directory: string, name: string) => {
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(
    path.join(directory, "package.json"),
    JSON.stringify({ name }),
  );
};

const repository = path.join(scratch, "repository");
fs.mkdirSync(path.join(repository, ".git"), { recursive: true });
manifest(repository, "monorepo");
manifest(path.join(repository, "apps/web"), "web");
fs.mkdirSync(path.join(repository, "apps/web/src/deep"), { recursive: true });
fs.mkdirSync(path.join(repository, "docs"), { recursive: true });

describe("app", () => {
  it("is the directory's own package.json", () => {
    expect(app(path.join(repository, "apps/web"))).toEqual({
      root: path.join(repository, "apps/web"),
      name: "web",
      deployPathsIgnore: [],
      s3Credentials: {},
    });
  });

  it("walks up to the nearest package.json", () => {
    expect(app(path.join(repository, "apps/web/src/deep"))).toEqual({
      root: path.join(repository, "apps/web"),
      name: "web",
      deployPathsIgnore: [],
      s3Credentials: {},
    });
    expect(app(path.join(repository, "docs"))).toEqual({
      root: repository,
      name: "monorepo",
      deployPathsIgnore: [],
      s3Credentials: {},
    });
  });

  it("reads the deploy paths-ignore globs from package.json's rigging field", () => {
    const directory = path.join(scratch, "excluding");
    fs.mkdirSync(path.join(directory, ".git"), { recursive: true });
    fs.writeFileSync(
      path.join(directory, "package.json"),
      JSON.stringify({
        name: "books",
        rigging: { deployPathsIgnore: ["main.journal", "years/**"] },
      }),
    );
    expect(app(directory).deployPathsIgnore).toStrictEqual([
      "main.journal",
      "years/**",
    ]);
  });

  it("reads an app whose rigging field also declares refs", () => {
    const directory = path.join(scratch, "with-refs");
    fs.mkdirSync(path.join(directory, ".git"), { recursive: true });
    fs.writeFileSync(
      path.join(directory, "package.json"),
      JSON.stringify({
        name: "mail",
        rigging: {
          deployPathsIgnore: ["docs/**"],
          refs: { "mcp-server-mail": { repo: "a/b", tag: "1.0" } },
        },
      }),
    );
    expect(app(directory)).toMatchObject({
      name: "mail",
      deployPathsIgnore: ["docs/**"],
    });
  });

  it("refuses a key under rigging that rigging does not read, naming it, and keeps package.json's own keys open", () => {
    const directory = path.join(scratch, "unknown-key");
    fs.mkdirSync(path.join(directory, ".git"), { recursive: true });
    const write = (rigging: unknown) => {
      fs.writeFileSync(
        path.join(directory, "package.json"),
        JSON.stringify({ name: "biz", private: true, scripts: {}, rigging }),
      );
    };
    write({ deployPathsIgnore: [], deployPathIgnore: ["docs/**"] });
    expect(() => app(directory)).toThrow(
      `package.json's rigging holds a key rigging does not read\n  at ["deployPathIgnore"]`,
    );
    write({ deployPathsIgnore: ["docs/**"] });
    expect(app(directory)).toMatchObject({
      name: "biz",
      deployPathsIgnore: ["docs/**"],
    });
  });

  describe("s3Credentials", () => {
    const appWith = (rigging: unknown) => {
      const directory = fs.mkdtempSync(path.join(scratch, "credentials-"));
      fs.mkdirSync(path.join(directory, ".git"));
      fs.writeFileSync(
        path.join(directory, "package.json"),
        JSON.stringify({ name: "biz", rigging }),
      );
      return () => app(directory);
    };

    it("reads each variable's access and per-stage buckets", () => {
      const s3Credentials = {
        UPLOAD_PROBE_S3: {
          access: "write",
          buckets: { staging: "biz-staging-upload-probe" },
        },
        ARCHIVE_S3: {
          access: "read-write",
          buckets: {
            staging: "biz-archive-staging",
            production: "biz-archive",
          },
        },
      };
      expect(appWith({ s3Credentials })().s3Credentials).toStrictEqual(
        s3Credentials,
      );
    });

    it("defaults to none", () => {
      expect(appWith({ deployPathsIgnore: [] })().s3Credentials).toStrictEqual(
        {},
      );
    });

    it("refuses a name that is not UPPER_SNAKE or that rigging's own variables use, naming it", () => {
      for (const name of [
        "upload_s3",
        "UPLOAD-S3",
        "_UPLOAD",
        "CLOUDFLARE_S3",
        "RIGGING_S3",
        "DEVKIT_STAGE_RUN",
      ]) {
        const read = appWith({
          s3Credentials: {
            OK_S3: { access: "read", buckets: {} },
            [name]: { access: "read", buckets: {} },
          },
        });
        expect(read).toThrow(`rigging.s3Credentials names ${name}:`);
      }
    });

    it("refuses an unknown access or an invalid bucket name", () => {
      for (const credential of [
        { access: "admin", buckets: {} },
        { access: "read", buckets: { staging: "Upper_Case" } },
      ])
        expect(appWith({ s3Credentials: { UPLOAD_S3: credential } })).toThrow();
    });
  });

  it("defaults to the working directory", () => {
    expect(app().root).toBe(app(process.cwd()).root);
  });

  it("stops at the repository's top level: a manifest above it is another project's", () => {
    manifest(path.join(scratch, "outer"), "outer");
    const inner = path.join(scratch, "outer/inner");
    fs.mkdirSync(path.join(inner, ".git"), { recursive: true });
    fs.mkdirSync(path.join(inner, "src"), { recursive: true });
    expect(() => app(path.join(inner, "src"))).toThrow(NoAppError);
  });

  it("stops at a worktree's `.git` file", () => {
    const worktree = path.join(scratch, "worktrees/task");
    fs.mkdirSync(path.join(worktree, "src"), { recursive: true });
    fs.writeFileSync(path.join(worktree, ".git"), "gitdir: elsewhere\n");
    manifest(path.join(scratch, "worktrees"), "above");
    expect(() => app(path.join(worktree, "src"))).toThrow(NoAppError);
    manifest(worktree, "task");
    expect(app(path.join(worktree, "src")).name).toBe("task");
  });

  it("fails with a NoAppError outside any repository", () => {
    const outside = path.join(scratch, "nowhere/at/all");
    fs.mkdirSync(outside, { recursive: true });
    expect(() => app(outside)).toThrow(NoAppError);
    expect(() => app(outside)).toThrow(outside);
  });
});
