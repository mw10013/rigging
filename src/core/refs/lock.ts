import * as os from "node:os";
import process from "node:process";

import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

export class SyncInProgressError extends Schema.TaggedError<SyncInProgressError>()(
  "SyncInProgressError",
  { message: Schema.String },
) {}

const CLAIM = /^\.sync-lock\.(?<pid>\d+)\.(?<host>.+)$/u;

const stagingPrefix = (name: string) => `.${name}-`;

const isStagingOf = (entry: string, name: string) =>
  entry.startsWith(stagingPrefix(name)) &&
  /^[A-Za-z0-9]{6}$/u.test(entry.slice(stagingPrefix(name).length));

const alive = (pid: number) =>
  Effect.sync(() => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "EPERM";
    }
  });

export const staging = Effect.fnUntraced(function* (
  directory: string,
  name: string,
) {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.makeTempDirectoryScoped({
    directory,
    prefix: stagingPrefix(name),
  });
});

export const exclusive = Effect.fn("Lock.exclusive")(function* <A, E, R>(
  directory: string,
  names: readonly string[],
  use: Effect.Effect<A, E, R>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const host = os.hostname();
  const own = `.sync-lock.${String(process.pid)}.${host}`;
  const claim = path.join(directory, own);
  return yield* Effect.acquireUseRelease(
    fs.makeDirectory(claim, { recursive: true }),
    () =>
      Effect.gen(function* () {
        const entries = yield* fs.readDirectory(directory);
        const stale: string[] = [];
        for (const entry of entries) {
          const other = entry === own ? undefined : CLAIM.exec(entry)?.groups;
          if (other?.pid === undefined || other.host === undefined) continue;
          if (other.host === host && !(yield* alive(Number(other.pid)))) {
            stale.push(entry);
            continue;
          }
          return yield* new SyncInProgressError({
            message: `Another sync is running in ${directory}: process ${other.pid} on ${other.host}. Try again when it finishes.${other.host === host ? "" : ` If it is not running, remove ${path.join(directory, entry)}.`}`,
          });
        }
        yield* Effect.forEach(
          [
            ...stale,
            ...entries.filter((entry) =>
              names.some((name) => isStagingOf(entry, name)),
            ),
          ],
          (entry) =>
            fs.remove(path.join(directory, entry), {
              recursive: true,
              force: true,
            }),
          { discard: true },
        );
        return yield* use;
      }),
    () => fs.remove(claim, { recursive: true }).pipe(Effect.orDie),
  );
});
