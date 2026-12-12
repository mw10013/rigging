import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { runCommand } from "./command.ts";

describe("runCommand", () => {
  it.live("drains both pipes while forwarding input and environment", () =>
    Effect.gen(function* () {
      const stdout = yield* runCommand(
        process.execPath,
        [
          "-e",
          `
        process.stderr.write("x".repeat(1024 * 1024));
        process.stdout.write(process.env.PREFIX);
        process.stdin.pipe(process.stdout);
      `,
        ],
        "input",
        { PREFIX: "received " },
      );
      assert.strictEqual(stdout, "received input");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("reports a nonzero exit with stderr", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(
        runCommand(process.execPath, [
          "-e",
          'console.error("failed"); process.exitCode = 7',
        ]),
      );
      assert.strictEqual(error._tag, "CommandError");
      assert.match(error.message, /exited 7: failed/u);
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
