import * as Effect from "effect/Effect";
import type * as ChildProcess from "effect/process/ChildProcess";
import * as Stream from "effect/Stream";

/** Drain both pipes concurrently so a full pipe cannot block the child's exit. */
export const capture = Effect.fnUntraced(function* (
  command: ChildProcess.Command,
) {
  const child = yield* command;
  return yield* Effect.all(
    {
      stdout: Stream.mkString(Stream.decodeText(child.stdout)),
      stderr: Stream.mkString(Stream.decodeText(child.stderr)),
      exitCode: child.exitCode,
    },
    { concurrency: "unbounded" },
  );
}, Effect.scoped);
