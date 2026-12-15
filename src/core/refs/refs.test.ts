import { describe, expect, it } from "@effect/vitest";
import * as Option from "effect/Option";

import * as Refs from "./refs.ts";

const context: Refs.Context = {
  project: Option.some({
    direct: new Map([
      ["effect", { name: "effect", version: "4.2.1" }],
      ["vitest", { name: "vitest", version: "5.1.2" }],
    ]),
    installs: new Map([
      ["effect", [{ version: "4.2.1", dependents: ["."] }]],
      ["vitest", [{ version: "5.1.2", dependents: ["."] }]],
      ["@effect/platform-node", [{ version: "4.2.1", dependents: ["."] }]],
      [
        "@effect/platform",
        [
          { version: "0.90.0", dependents: ["@a/b"] },
          { version: "0.91.0", dependents: ["@c/d"] },
        ],
      ],
      ["@scope-a/tool", [{ version: "1.0.0", dependents: ["x"] }]],
    ]),
  }),
  npmGlobals: [
    { name: "vitest", version: "4.0.0" },
    { name: "cf", version: "1.0.0" },
    { name: "@scope-b/tool", version: "2.0.0" },
  ],
};

describe("resolve", () => {
  it("prefers the project's lock over a global install of the same name", () => {
    expect(Refs.resolve(context, "vitest")).toMatchObject({
      _tag: "Found",
      ref: {
        _tag: "Lock",
        package: { name: "vitest", version: "5.1.2" },
      },
    });
  });

  it("finds a global from the table and from vp's npm installs", () => {
    expect(Refs.resolve(context, "cloudflare-docs")).toMatchObject({
      _tag: "Found",
      ref: { _tag: "Branch", repo: "cloudflare/cloudflare-docs" },
    });
    expect(Refs.resolve(context, "t3code")).toMatchObject({
      _tag: "Found",
      ref: { _tag: "Command", command: ["t3", "--version"] },
    });
    expect(Refs.resolve(context, "cf")).toMatchObject({
      _tag: "Found",
      ref: { _tag: "NpmGlobal", package: { name: "cf", version: "1.0.0" } },
    });
  });

  it("resolves a name after the slash when one scoped package has it", () => {
    expect(Refs.resolve(context, "platform-node")).toMatchObject({
      _tag: "Found",
      ref: {
        _tag: "Lock",
        package: { name: "@effect/platform-node", version: "4.2.1" },
      },
    });
  });

  it("lists every candidate when the name after the slash is shared", () => {
    expect(Refs.resolve(context, "tool")).toEqual({
      _tag: "Ambiguous",
      name: "tool",
      candidates: [
        { name: "@scope-a/tool", version: "1.0.0", dependents: ["x"] },
        { name: "@scope-b/tool", version: "2.0.0", dependents: ["global npm"] },
      ],
    });
  });

  it("lists every version of a package the project does not depend on directly", () => {
    expect(Refs.resolve(context, "@effect/platform")).toMatchObject({
      _tag: "Ambiguous",
      candidates: [{ version: "0.90.0" }, { version: "0.91.0" }],
    });
  });

  it("names the direct dependencies and globals when nothing matches", () => {
    expect(Refs.resolve(context, "nope")).toEqual({
      _tag: "Missing",
      name: "nope",
      available: [
        "@scope-b/tool",
        "cf",
        "cloudflare-docs",
        "cursor-plugins",
        "effect",
        "executor",
        "hledger",
        "t3code",
        "vitest",
      ],
    });
  });
});
