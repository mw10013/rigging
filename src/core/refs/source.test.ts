import { describe, expect, it } from "@effect/vitest";
import * as Option from "effect/Option";

import * as Source from "./source.ts";

describe("repoOf", () => {
  it("reads owner/name from every GitHub url form npm publishes", () => {
    for (const url of [
      "git+https://github.com/Effect-TS/effect.git",
      "https://github.com/Effect-TS/effect",
      "git+ssh://git@github.com/Effect-TS/effect.git",
      "git://github.com/Effect-TS/effect.git",
      "git@github.com:Effect-TS/effect.git",
      "github:Effect-TS/effect",
      "Effect-TS/effect",
    ])
      expect(Source.repoOf(url), url).toEqual(Option.some("Effect-TS/effect"));
  });

  it("rejects a repository outside GitHub", () => {
    expect(Source.repoOf("git+https://gitlab.com/o/r.git")).toEqual(
      Option.none(),
    );
    expect(Source.repoOf("gitlab:o/r")).toEqual(Option.none());
  });
});

describe("versionToken", () => {
  it("takes the first version from a tool's --version output", () => {
    expect(Source.versionToken("t3 v0.1.17-nightly.20261215.6253")).toEqual(
      Option.some("0.1.17-nightly.20261215.6253"),
    );
    expect(Source.versionToken("hledger 2.0, mac-aarch64")).toEqual(
      Option.some("2.0"),
    );
    expect(Source.versionToken("no version")).toEqual(Option.none());
  });
});

describe("commitOfTag", () => {
  const PEELED = "a".repeat(40);
  const TAG = "b".repeat(40);
  const BARE = "c".repeat(40);
  const output = [
    `${TAG}\trefs/tags/v1.2.3`,
    `${PEELED}\trefs/tags/v1.2.3^{}`,
    `${BARE}\trefs/tags/1.2.3`,
  ].join("\n");

  it("takes the first candidate the remote has, peeling an annotated tag", () => {
    expect(
      Source.commitOfTag(output, Source.packageTags("pkg", "1.2.3")),
    ).toEqual(Option.some(PEELED));
    expect(Source.commitOfTag(output, ["1.2.3"])).toEqual(Option.some(BARE));
  });

  it("finds nothing when no candidate is a tag", () => {
    expect(Source.commitOfTag(output, ["v9.9.9"])).toEqual(Option.none());
  });
});

describe("Repo", () => {
  it("rejects dot segments", () => {
    for (const slug of ["../..", "a/..", "./r", "a/."])
      expect(Source.Repo.makeOption(slug), slug).toEqual(Option.none());
    expect(Source.Repo.makeOption("vercel/next.js")).toEqual(
      Option.some("vercel/next.js"),
    );
  });
});
