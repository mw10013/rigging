import { spawnSync } from "node:child_process";
import * as path from "node:path";

import { describe, expect, it } from "vite-plus/test";

const ENTRY = path.resolve(import.meta.dirname, "../../bin/rigging.ts");
const TIMEOUT = 60_000;

const rigging = (...args: string[]) =>
  spawnSync("vpx", [ENTRY, "browser", ...args], { encoding: "utf8" });

describe("rigging browser", () => {
  it(
    "lists start, login and status",
    () => {
      const result = rigging("--help");
      expect(result.status).toBe(0);
      for (const name of ["start", "login", "status"])
        expect(result.stdout).toContain(name);
    },
    TIMEOUT,
  );

  it(
    "takes one optional url for login",
    () => {
      const result = rigging("login", "--help");
      expect(result.status).toBe(0);
      expect(result.stdout).toContain("url");
    },
    TIMEOUT,
  );

  it.each([
    ["login", "https://a.example", "https://b.example"],
    ["start", "extra"],
    ["status", "extra"],
    ["stop"],
  ])(
    "exits 2 on %s with bad arguments",
    (...args) => {
      expect(rigging(...args).status).toBe(2);
    },
    TIMEOUT,
  );
});
