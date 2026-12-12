import * as Effect from "effect/Effect";
import * as ChildProcess from "effect/process/ChildProcess";
import * as Schema from "effect/Schema";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";

import { capture } from "#rigging/core/child-process.ts";

export class CommandFailedError extends Schema.TaggedError<CommandFailedError>()(
  "CommandFailedError",
  { command: Schema.String, directory: Schema.String, detail: Schema.String },
) {
  override get message() {
    return `${this.command} failed in ${this.directory}: ${this.detail}`;
  }
}

const lastLine = (text: string) =>
  text.trim().split("\n").at(-1) ?? "no output";

const command = (
  directory: string,
  program: string,
  args: readonly string[],
  env?: Readonly<Record<string, string>>,
) =>
  ChildProcess.make(program, args, {
    cwd: directory,
    stdin: "ignore",
    extendEnv: true,
    ...(env === undefined ? {} : { env }),
  });

const failed =
  (directory: string, program: string, args: readonly string[]) =>
  (error: { readonly message: string }) =>
    new CommandFailedError({
      command: [program, ...args].join(" "),
      directory,
      detail: error.message,
    });

export const run = Effect.fn("Process.run")(function* (
  directory: string,
  program: string,
  args: readonly string[],
  env?: Readonly<Record<string, string>>,
) {
  const output = yield* capture(command(directory, program, args, env)).pipe(
    Effect.mapError(failed(directory, program, args)),
  );
  if (output.exitCode !== 0)
    return yield* new CommandFailedError({
      command: [program, ...args].join(" "),
      directory,
      detail: lastLine(output.stderr || output.stdout),
    });
  return output.stdout;
});

const streamExitCode = Effect.fnUntraced(function* (
  process: ChildProcess.Command,
) {
  const stdio = yield* Stdio.Stdio;
  const child = yield* process;
  yield* Stream.run(child.all, stdio.stderr());
  return yield* child.exitCode;
}, Effect.scoped);

export const stream = Effect.fn("Process.stream")(function* (
  directory: string,
  program: string,
  args: readonly string[],
  env?: Readonly<Record<string, string>>,
) {
  const exitCode = yield* streamExitCode(
    command(directory, program, args, env),
  ).pipe(Effect.mapError(failed(directory, program, args)));
  if (exitCode !== 0)
    return yield* new CommandFailedError({
      command: [program, ...args].join(" "),
      directory,
      detail: `exit code ${String(exitCode)}`,
    });
});
