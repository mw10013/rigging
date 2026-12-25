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
      s3Grants: {},
    });
  });

  it("walks up to the nearest package.json", () => {
    expect(app(path.join(repository, "apps/web/src/deep"))).toEqual({
      root: path.join(repository, "apps/web"),
      name: "web",
      deployPathsIgnore: [],
      s3Grants: {},
    });
    expect(app(path.join(repository, "docs"))).toEqual({
      root: repository,
      name: "monorepo",
      deployPathsIgnore: [],
      s3Grants: {},
    });
  });

  const appWith = (rigging: unknown, name = "biz") => {
    const directory = fs.mkdtempSync(path.join(scratch, "app-"));
    fs.mkdirSync(path.join(directory, ".git"));
    fs.writeFileSync(
      path.join(directory, "package.json"),
      JSON.stringify({ name, private: true, scripts: {}, rigging }),
    );
    return () => app(directory);
  };

  it("reads the deploy paths-ignore globs from package.json's rigging field", () => {
    expect(
      appWith({ deployPathsIgnore: ["main.journal", "years/**"] }, "books")()
        .deployPathsIgnore,
    ).toStrictEqual(["main.journal", "years/**"]);
  });

  it("reads an app whose rigging field also declares refs", () => {
    expect(
      appWith(
        {
          deployPathsIgnore: ["docs/**"],
          refs: { "mcp-server-mail": { repo: "a/b", tag: "1.0" } },
        },
        "mail",
      )(),
    ).toMatchObject({
      name: "mail",
      deployPathsIgnore: ["docs/**"],
    });
  });

  it("refuses a key under rigging that rigging does not read, naming it, and keeps package.json's own keys open", () => {
    expect(
      appWith({ deployPathsIgnore: [], deployPathIgnore: ["docs/**"] }),
    ).toThrow(
      `package.json's rigging holds a key rigging does not read\n  at ["deployPathIgnore"]`,
    );
    expect(appWith({ deployPathsIgnore: ["docs/**"] })()).toMatchObject({
      name: "biz",
      deployPathsIgnore: ["docs/**"],
    });
  });

  describe("s3Grants", () => {
    it("reads each variable's access and per-stage buckets", () => {
      const s3Grants = {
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
      expect(appWith({ s3Grants })().s3Grants).toStrictEqual(s3Grants);
    });

    it("defaults to none", () => {
      expect(appWith({ deployPathsIgnore: [] })().s3Grants).toStrictEqual({});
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
          s3Grants: {
            OK_S3: { access: "read", buckets: {} },
            [name]: { access: "read", buckets: {} },
          },
        });
        expect(read).toThrow(`rigging.s3Grants names ${name}:`);
      }
    });

    it("refuses an unknown access or an invalid bucket name", () => {
      for (const grant of [
        { access: "admin", buckets: {} },
        { access: "read", buckets: { staging: "Upper_Case" } },
      ])
        expect(appWith({ s3Grants: { UPLOAD_S3: grant } })).toThrow();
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
