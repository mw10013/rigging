import { parseEnv } from "node:util";

import * as Result from "effect/Result";
import { describe, expect, it } from "vite-plus/test";

import { parseDotenv, serializeDotenv } from "./dotenv.ts";

const ALPHABET = [
  "a",
  "Z",
  "0",
  " ",
  "\t",
  "\n",
  "'",
  '"',
  "`",
  "#",
  "=",
  "$",
  "{",
  "}",
  "\\",
  "n",
  "é",
  "😀",
];

const randomValues = (count: number, seed: number): readonly string[] => {
  let state = seed;
  const next = () => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
    return state;
  };
  return Array.from({ length: count }, () =>
    Array.from(
      { length: next() % 12 },
      () => ALPHABET[next() % ALPHABET.length] ?? "",
    ).join(""),
  );
};

const quoteKinds = (value: string) =>
  ["'", '"', "`"].filter((quote) => value.includes(quote)).length;

describe("serializeDotenv", () => {
  it("writes values parseEnv reads back unchanged: multi-line, quoted, with #, =, $ and backslashes", () => {
    const values = {
      PEM: "-----BEGIN KEY-----\nabc+/=\n-----END KEY-----",
      HASH: "a #not a comment",
      EQUALS: "a=b==",
      DOLLAR: "$HOME $(whoami) $$ $1",
      BACKSLASH_N: String.raw`C:\new\n`,
      SINGLE: "it's",
      DOUBLE: 'say "hi"',
      BACKTICK: "`cmd`",
      TWO_KINDS: `it's "quoted"`,
      ALL_THREE_BARE: `a'b"c\`d`,
      SPACED: "  padded  ",
      EMPTY: "",
      JSON: '{"a":[1,"#"]}',
      LEADING_QUOTE: `"half`,
    };
    const written = serializeDotenv(values);
    expect(Result.isSuccess(written)).toBe(true);
    if (Result.isSuccess(written))
      expect(parseEnv(written.success)).toStrictEqual(values);
  });

  it("round-trips every value without a carriage return that has at most two kinds of quote, alone and together", () => {
    const values = randomValues(5000, 42).filter(
      (value) => quoteKinds(value) < 3,
    );
    expect(values.length).toBeGreaterThan(4000);
    for (const value of values) {
      const written = serializeDotenv({ VALUE: value });
      expect(Result.isSuccess(written), JSON.stringify(value)).toBe(true);
      if (Result.isSuccess(written))
        expect(parseEnv(written.success), JSON.stringify(value)).toStrictEqual({
          VALUE: value,
        });
    }
    const many = Object.fromEntries(
      values.slice(0, 500).map((value, index) => [`V${String(index)}`, value]),
    );
    const written = serializeDotenv(many);
    expect(
      Result.isSuccess(written) && parseEnv(written.success),
    ).toStrictEqual(many);
  });

  it("writes any value it accepts so parseEnv reads it back unchanged", () => {
    for (const value of randomValues(5000, 7)) {
      const written = serializeDotenv({ VALUE: value });
      if (Result.isSuccess(written))
        expect(parseEnv(written.success), JSON.stringify(value)).toStrictEqual({
          VALUE: value,
        });
    }
  });

  it("names each variable no dotenv can hold, and writes nothing", () => {
    expect(
      serializeDotenv({
        OK: "fine",
        CR: "a\r\nb",
        ALL_THREE: `\n'"\``,
        LEADING: ` '"\``,
        "BAD NAME": "x",
      }),
    ).toStrictEqual(Result.fail(["CR", "ALL_THREE", "LEADING", "BAD NAME"]));
  });
});

describe("parseDotenv", () => {
  it("reads what serializeDotenv writes", () => {
    const values = { A: "1", B: "two\nlines" };
    const written = serializeDotenv(values);
    expect(
      Result.isSuccess(written) && parseDotenv(written.success),
    ).toStrictEqual(values);
  });
});
