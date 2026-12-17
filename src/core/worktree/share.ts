import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { run } from "./process.ts";

export class SharedPathError extends Schema.TaggedError<SharedPathError>()(
  "SharedPathError",
  { path: Schema.String, expected: Schema.String },
) {
  override get message() {
    return `${this.path} is not a link to ${this.expected}; remove it and run rigging worktree init`;
  }
}

const ENV_FILE = /(?:^|\/)\.env(?:\.[^/]+)?$/u;

/**
 * `--directory` reports a directory with nothing tracked inside as one entry
 * ending in `/`, so git never descends into `node_modules`, and no worktree
 * could hold a path beneath an untracked directory anyway.
 */
export const discover = Effect.fn("Share.discover")(function* (main: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const candidates = (yield* run(main, "git", [
    "ls-files",
    "-z",
    "--others",
    "--directory",
  ]))
    .split("\0")
    .filter(
      (entry) =>
        ENV_FILE.test(entry) && !entry.split("/").includes("node_modules"),
    )
    .toSorted();
  const paths = yield* Effect.filter(candidates, (entry) =>
    fs
      .readLink(path.join(main, entry))
      .pipe(Effect.match({ onFailure: () => true, onSuccess: () => false })),
  );
  return paths;
});

export const link = Effect.fn("Share.link")(function* (
  worktree: string,
  main: string,
  paths: readonly string[],
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  for (const relative of paths) {
    if (!(yield* fs.exists(path.join(worktree, path.dirname(relative)))))
      continue;
    const at = path.join(worktree, relative);
    const target = path.join(main, relative);
    const existing = yield* fs.readLink(at).pipe(Effect.option);
    if (Option.contains(existing, target)) continue;
    if (Option.isSome(existing) || (yield* fs.exists(at)))
      return yield* new SharedPathError({ path: at, expected: target });
    yield* fs.symlink(target, at);
    yield* Console.error(
      `rigging worktree: linked ${relative} to the main checkout's`,
    );
  }
});

export const share = Effect.fn("Share.share")(function* (
  worktree: string,
  main: string,
) {
  yield* link(worktree, main, yield* discover(main));
});
