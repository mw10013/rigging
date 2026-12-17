import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { files, ServerRecordJson, SERVERS_DIRECTORY } from "./server/domain.ts";
import { stopRecorded } from "./server/server.ts";

export class InvalidServerRecordError extends Schema.TaggedError<InvalidServerRecordError>()(
  "InvalidServerRecordError",
  { path: Schema.String },
) {
  override get message() {
    return `Cannot safely stop the server recorded in ${this.path}`;
  }
}

/** Stop every recorded server in this checkout, even after dependencies were removed. */
export const stopAllServers = Effect.fn("Server.stopAllServers")(function* (
  checkout: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const pending = [path.resolve(checkout)];
  const stopped: { readonly dir: string; readonly name: string }[] = [];
  const entries = (dir: string) =>
    fs
      .readDirectoryEntries(dir)
      .pipe(
        Effect.map((items) =>
          items.toSorted((a, b) => a.name.localeCompare(b.name)),
        ),
      );
  const [state, servers] = SERVERS_DIRECTORY.split("/");
  for (const dir of pending) {
    for (const entry of yield* entries(dir)) {
      if (
        entry.type !== "Directory" ||
        entry.name === "node_modules" ||
        entry.name === ".git"
      )
        continue;
      const sub = path.join(dir, entry.name);
      if (entry.name !== state) {
        pending.push(sub);
        continue;
      }
      if (
        !(yield* entries(sub)).some(
          (item) => item.name === servers && item.type === "Directory",
        )
      )
        continue;
      const root = path.join(sub, servers);
      for (const server of yield* entries(root)) {
        if (server.type !== "Directory") continue;
        const folder = path.join(root, server.name);
        const file = (yield* entries(folder)).find(
          (item) => item.name === "record.json",
        );
        if (file === undefined) continue;
        const recordPath = path.join(folder, file.name);
        const invalid = new InvalidServerRecordError({ path: recordPath });
        if (file.type !== "File") return yield* invalid;
        const record = yield* Schema.decodeUnknownEffect(ServerRecordJson)(
          yield* fs.readFileString(recordPath),
        ).pipe(Effect.mapError(() => invalid));
        if (
          path.join(dir, files(record.name).record) !== recordPath ||
          record.group <= 1
        )
          return yield* invalid;
        yield* stopRecorded(dir, record.name, record);
        stopped.push({ dir, name: record.name });
      }
    }
  }
  return stopped;
});
