import { describe, expect, it } from "@effect/vitest";

import { integProject } from "#rigging/cloudflare/test.ts";

const SETUP = "@mw10013/rigging/cloudflare/integ-setup";

describe("integProject", () => {
  it("runs a caller's globalSetup after the preset's", () => {
    expect(
      integProject(() => "test-x", { globalSetup: "./seed.ts" }).test
        ?.globalSetup,
    ).toEqual([SETUP, "./seed.ts"]);
    expect(
      integProject(() => "test-x", { globalSetup: ["./a.ts", "./b.ts"] }).test
        ?.globalSetup,
    ).toEqual([SETUP, "./a.ts", "./b.ts"]);
  });

  it("keeps the preset's globalSetup when the caller names none", () => {
    expect(integProject(() => "test-x").test?.globalSetup).toEqual([SETUP]);
  });
});
