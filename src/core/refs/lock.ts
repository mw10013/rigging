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

const stagingOf = (name: string) =>
  new RegExp(`^\\.${name}-[A-Za-z0-9]{6}$`, "u");

const alive = (pid: number) =>
  Effect.sync(() => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "EPERM";
    }
  });

/**
 * A folder in `directory` for downloading `name`, removed when the scope
 * closes. A crash leaves it, and the next `exclusive` on `directory`
 * removes it.
 */
export const staging = Effect.fnUntraced(function* (
  directory: string,
  name: string,
) {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.makeTempDirectoryScoped({ directory, prefix: `.${name}-` });
});

/**
 * Runs `use` while this process holds the sync lock of `directory`.
 *
 * The lock is one claim per process, a folder `.sync-lock.<pid>.<host>`.
 * A sync makes its claim before it lists the others, so of two syncs that
 * overlap, at least one sees the other. A claim from another host, or from
 * a pid still alive on this one, fails this sync; both may fail, and
 * neither changes anything. Holding the lock, a sync removes the claims of
 * dead pids and every staging folder of `names`, since only a holder makes
 * one. Assumes `directory` is used from one host: a claim from another
 * host is never taken over.
 */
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
        const staged = names.map(stagingOf);
        yield* Effect.forEach(
          [
            ...stale,
            ...entries.filter((entry) =>
              staged.some((pattern) => pattern.test(entry)),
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
