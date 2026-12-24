import * as Config from "effect/Config";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import type * as PnpmLock from "./pnpm-lock.ts";
import * as Process from "./process.ts";
import { OVERRIDES, type Ref } from "./refs.ts";
import {
  Commit,
  commitOfTag,
  packageTags,
  Repo,
  repoOf,
  type Source,
  tagsFromTemplate,
  toolTags,
  versionToken,
} from "./source.ts";

export class SourceNotFoundError extends Schema.TaggedError<SourceNotFoundError>()(
  "SourceNotFoundError",
  { message: Schema.String },
) {}

const POINTER_TTL = Duration.hours(24);
const DEFAULT_BRANCH = "HEAD";
const STAGING_TTL = Duration.hours(24);
export const COPY_TTL = Duration.days(30);
const PURGE_INTERVAL = Duration.hours(24);

const Located = Schema.Struct({ repo: Repo, commit: Commit });
type Located = typeof Located.Type;

const Indexed = Schema.fromJsonString(
  Schema.Struct({
    repo: Repo,
    commit: Commit,
    directory: Schema.OptionFromOptionalKey(Schema.String),
  }),
  { space: 2 },
);

const Pointer = Schema.fromJsonString(
  Schema.Struct({
    version: Schema.String,
    checkedAt: Schema.DateTimeUtcFromString,
    current: Located,
  }),
  { space: 2 },
);
type Pointer = typeof Pointer.Type;

const Recorded = Schema.fromJsonString(
  Schema.Union([Located, Schema.Struct({ current: Located })]),
);

const copyOf = (recorded: typeof Recorded.Type): Located =>
  "current" in recorded ? recorded.current : recorded;

const Manifest = Schema.Struct({
  version: Schema.String,
  bundledVersions: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  repository: Schema.optional(
    Schema.Union([
      Schema.String,
      Schema.Struct({
        url: Schema.String,
        directory: Schema.optional(Schema.String),
      }),
    ]),
  ),
});

const PackageName = Schema.fromJsonString(
  Schema.Struct({ name: Schema.optional(Schema.String) }),
);

export const root = Effect.gen(function* () {
  const path = yield* Path.Path;
  const xdg = Option.filter(
    yield* Config.option(Config.String("XDG_CACHE_HOME")),
    (value) => value !== "",
  );
  const base = Option.isSome(xdg)
    ? xdg.value
    : path.join(yield* Config.String("HOME"), ".cache");
  return path.join(base, "rigging", "refs", "v1");
});

const entryOf = (path: Path.Path, cache: string, located: Located) =>
  path.join(cache, `${located.repo}@${located.commit}`);

const npmIndexOf = (path: Path.Path, cache: string, target: PnpmLock.Package) =>
  path.join(
    cache,
    "index",
    "npm",
    `${encodeURIComponent(target.name)}@${target.version}.json`,
  );

const tagIndexOf = (path: Path.Path, cache: string, repo: Repo, tag: string) =>
  path.join(cache, "index", "tag", `${repo}@${encodeURIComponent(tag)}.json`);

const globalIndexOf = (path: Path.Path, cache: string, name: string) =>
  path.join(cache, "index", "global", `${name}.json`);

const repoIndexOf = (path: Path.Path, cache: string, repo: Repo) =>
  path.join(cache, "index", "repo", `${repo}.json`);

const usedOf = (path: Path.Path, cache: string, located: Located) =>
  path.join(cache, "index", "used", `${located.repo}@${located.commit}`);

const purgedOf = (path: Path.Path, cache: string) =>
  path.join(cache, "index", "purged");

const indexOf = (path: Path.Path, cache: string, ref: Ref) =>
  Match.valueTags(ref, {
    Lock: ({ package: target }) => npmIndexOf(path, cache, target),
    NpmGlobal: ({ package: target }) => npmIndexOf(path, cache, target),
    Release: ({ package: target }) => npmIndexOf(path, cache, target),
    Bundled: ({ package: target }) => npmIndexOf(path, cache, target),
    Repo: ({ repo }) => repoIndexOf(path, cache, repo),
    Command: ({ name }) => globalIndexOf(path, cache, name),
    Tag: ({ repo, tag }) => tagIndexOf(path, cache, repo, tag),
  });

const read = Effect.fnUntraced(function* <A>(
  schema: Schema.Codec<A, string>,
  file: string,
) {
  const fs = yield* FileSystem.FileSystem;
  if (!(yield* fs.exists(file))) return Option.none<A>();
  return yield* Schema.decodeEffect(schema)(
    yield* fs.readFileString(file),
  ).pipe(Effect.option);
});

const modifiedAt = Effect.fnUntraced(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;
  return Option.map(
    Option.flatMap(
      yield* fs.stat(file).pipe(Effect.option),
      (info) => info.mtime,
    ),
    DateTime.fromDateUnsafe,
  );
});

const touch = Effect.fnUntraced(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.makeDirectory(path.dirname(file), { recursive: true });
  if (!(yield* fs.exists(file))) yield* fs.writeFileString(file, "");
  const now = DateTime.toDateUtc(yield* DateTime.now);
  yield* fs.utimes(file, now, now);
});

const staging = Effect.fnUntraced(function* (cache: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = path.join(cache, ".staging");
  yield* fs.makeDirectory(directory, { recursive: true });
  const cutoff = DateTime.subtractDuration(yield* DateTime.now, STAGING_TTL);
  for (const entry of yield* fs.readDirectory(directory)) {
    const stale = path.join(directory, entry);
    const modified = yield* modifiedAt(stale);
    if (Option.isSome(modified) && DateTime.isLessThan(modified.value, cutoff))
      yield* fs.remove(stale, { recursive: true, force: true });
  }
  return yield* fs.makeTempDirectoryScoped({ directory });
});

const moveInto = Effect.fnUntraced(function* (from: string, to: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const attempt = Effect.andThen(
    fs.makeDirectory(path.dirname(to), { recursive: true }),
    fs.rename(from, to),
  );
  yield* attempt.pipe(Effect.catch(() => attempt));
});

const write = Effect.fnUntraced(function* <A>(
  cache: string,
  schema: Schema.Codec<A, string>,
  file: string,
  value: A,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const text = yield* Schema.encodeEffect(schema)(value);
  yield* Effect.scoped(
    Effect.gen(function* () {
      const staged = path.join(yield* staging(cache), "file.json");
      yield* fs.writeFileString(staged, `${text}\n`);
      yield* moveInto(staged, file);
    }),
  );
});

const ensureEntry = Effect.fn("Cache.ensureEntry")(function* (
  cache: string,
  located: Located,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const entry = entryOf(path, cache, located);
  if (yield* fs.exists(entry)) return entry;
  yield* Effect.scoped(
    Effect.gen(function* () {
      const stage = yield* staging(cache);
      const archive = path.join(stage, "source.tar.gz");
      const contents = path.join(stage, "contents");
      yield* fs.makeDirectory(contents);
      const response = yield* HttpClient.get(
        `https://codeload.github.com/${located.repo}/tar.gz/${located.commit}`,
      ).pipe(Effect.flatMap(HttpClientResponse.filterStatusOk));
      yield* Stream.run(response.stream, fs.sink(archive));
      yield* Process.run(stage, "tar", [
        "-xzf",
        archive,
        "-C",
        contents,
        "--strip-components=1",
      ]);
      yield* moveInto(contents, entry).pipe(
        Effect.catch((error) =>
          Effect.flatMap(fs.exists(entry), (won) =>
            won ? Effect.void : Effect.fail(error),
          ),
        ),
      );
    }),
  );
  return entry;
});

const lsRemote = (repo: Repo, patterns: readonly string[]) =>
  Process.run(".", "git", [
    "ls-remote",
    `https://github.com/${repo}.git`,
    ...patterns,
  ]);

const tagCommit = Effect.fn("Cache.tagCommit")(function* (
  repo: Repo,
  tags: readonly string[],
) {
  const output = yield* lsRemote(
    repo,
    tags.flatMap((tag) => [`refs/tags/${tag}`, `refs/tags/${tag}^{}`]),
  );
  return yield* Option.match(commitOfTag(output, tags), {
    onNone: () =>
      Effect.fail(
        new SourceNotFoundError({
          message: `${repo} has no tag ${tags.join(", ")}`,
        }),
      ),
    onSome: Effect.succeed,
  });
});

const headCommit = Effect.fn("Cache.headCommit")(function* (repo: Repo) {
  const line = (yield* lsRemote(repo, ["HEAD"]))
    .split("\n")
    .find((entry) => entry.endsWith("\tHEAD"));
  return yield* Option.match(
    Option.flatMap(Option.fromNullishOr(line?.split("\t")[0]), (commit) =>
      Commit.makeOption(commit),
    ),
    {
      onNone: () =>
        Effect.fail(
          new SourceNotFoundError({
            message: `${repo} has no default branch`,
          }),
        ),
      onSome: Effect.succeed,
    },
  );
});

const directoryOf = Effect.fn("Cache.directoryOf")(function* (
  entry: string,
  name: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const manifests = (yield* fs.readDirectory(entry, { recursive: true }))
    .filter(
      (file) =>
        path.basename(file) === "package.json" &&
        !file.split(path.sep).includes("node_modules"),
    )
    .toSorted(
      (a, b) =>
        a.split(path.sep).length - b.split(path.sep).length ||
        a.localeCompare(b),
    );
  for (const manifest of manifests) {
    const declared = yield* Schema.decodeEffect(PackageName)(
      yield* fs.readFileString(path.join(entry, manifest)),
    ).pipe(Effect.option);
    if (Option.isSome(declared) && declared.value.name === name) {
      const directory = path.dirname(manifest);
      return directory === "." ? Option.none<string>() : Option.some(directory);
    }
  }
  return Option.none<string>();
});

export const manifestOf = Effect.fn("Cache.manifestOf")(function* (
  target: PnpmLock.Package,
) {
  const response = yield* HttpClient.get(
    `https://registry.npmjs.org/${target.name}/${target.version}`,
  );
  if (response.status === 404)
    return yield* new SourceNotFoundError({
      message: `npm has no ${target.name}@${target.version}`,
    });
  return yield* HttpClientResponse.filterStatusOk(response).pipe(
    Effect.flatMap(HttpClientResponse.schemaBodyJson(Manifest)),
  );
});

const EXACT_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u;

/** An exact version as given; anything else is a dist-tag, asked of npm each time, since tags move. */
export const release = Effect.fn("Cache.release")(function* (
  name: string,
  version: string,
) {
  if (EXACT_VERSION.test(version)) return { name, version };
  const manifest = yield* manifestOf({ name, version });
  return { name, version: manifest.version };
});

const npmSource = Effect.fn("Cache.npmSource")(function* (
  cache: string,
  target: PnpmLock.Package,
) {
  const path = yield* Path.Path;
  const file = npmIndexOf(path, cache, target);
  const indexed = yield* read(Indexed, file);
  if (Option.isSome(indexed)) {
    yield* ensureEntry(cache, indexed.value);
    return indexed.value;
  }
  const override = OVERRIDES[target.name] ?? {};
  const { repository } = yield* manifestOf(target);
  const declared =
    typeof repository === "string" ? { url: repository } : repository;
  const repo = yield* Option.match(
    override.repo === undefined
      ? Option.flatMap(Option.fromNullishOr(declared?.url), repoOf)
      : Option.some(Repo.make(override.repo)),
    {
      onNone: () =>
        Effect.fail(
          new SourceNotFoundError({
            message: `${target.name}@${target.version}: repository ${declared?.url ?? "(none)"} is not on GitHub`,
          }),
        ),
      onSome: Effect.succeed,
    },
  );
  const commit = yield* tagCommit(
    repo,
    override.tag === undefined
      ? packageTags(target.name, target.version)
      : tagsFromTemplate(override.tag, target.version),
  );
  const entry = yield* ensureEntry(cache, { repo, commit });
  const hint = override.directory ?? declared?.directory;
  const source: Source = {
    repo,
    commit,
    directory:
      hint === undefined
        ? yield* directoryOf(entry, target.name)
        : Option.some(hint),
  };
  yield* write(cache, Indexed, file, source);
  return source;
});

const tagSource = Effect.fn("Cache.tagSource")(function* (
  cache: string,
  repo: Repo,
  tag: string,
) {
  const path = yield* Path.Path;
  const file = tagIndexOf(path, cache, repo, tag);
  const indexed = yield* read(Indexed, file);
  if (Option.isSome(indexed)) {
    yield* ensureEntry(cache, indexed.value);
    return indexed.value;
  }
  const located = { repo, commit: yield* tagCommit(repo, [tag]) };
  yield* ensureEntry(cache, located);
  const source: Source = { ...located, directory: Option.none() };
  yield* write(cache, Indexed, file, source);
  return source;
});

const fresh = Effect.fnUntraced(function* (
  pointer: Option.Option<Pointer>,
  repo: Repo,
  version: string,
  ttl: Option.Option<Duration.Duration>,
) {
  if (Option.isNone(pointer)) return Option.none<Located>();
  const { current, checkedAt } = pointer.value;
  if (current.repo !== repo || pointer.value.version !== version)
    return Option.none<Located>();
  if (Option.isNone(ttl)) return Option.some(current);
  const now = yield* DateTime.now;
  return DateTime.isLessThan(now, DateTime.addDuration(checkedAt, ttl.value))
    ? Option.some(current)
    : Option.none<Located>();
});

const toolVersion = Effect.fn("Cache.toolVersion")(function* (
  ref: Extract<Ref, { readonly _tag: "Command" }>,
) {
  const [executable, ...args] = ref.command;
  const shown = ref.command.join(" ");
  const output = yield* Process.run(".", executable, args).pipe(
    Effect.mapError(
      () =>
        new SourceNotFoundError({
          message: `${ref.name}: \`${shown}\` failed; is it on PATH?`,
        }),
    ),
  );
  return yield* Option.match(versionToken(output), {
    onNone: () =>
      Effect.fail(
        new SourceNotFoundError({
          message: `${ref.name}: no version in \`${shown}\` output: ${output}`,
        }),
      ),
    onSome: Effect.succeed,
  });
});

const pointedSource = Effect.fnUntraced(function* <E, R>(
  cache: string,
  file: string,
  version: string,
  repo: Repo,
  ttl: Option.Option<Duration.Duration>,
  commit: Effect.Effect<Commit, E, R>,
) {
  const pointer = yield* read(Pointer, file);
  const kept = yield* fresh(pointer, repo, version, ttl);
  const located = Option.isSome(kept)
    ? kept.value
    : { repo, commit: yield* commit };
  yield* ensureEntry(cache, located);
  if (Option.isNone(kept))
    yield* write(cache, Pointer, file, {
      version,
      checkedAt: yield* DateTime.now,
      current: located,
    });
  return { ...located, directory: Option.none<string>() };
});

const sourceOf = (path: Path.Path, cache: string, ref: Ref) =>
  Match.valueTags(ref, {
    Lock: ({ package: target }) => npmSource(cache, target),
    NpmGlobal: ({ package: target }) => npmSource(cache, target),
    Release: ({ package: target }) => npmSource(cache, target),
    Bundled: ({ package: target }) => npmSource(cache, target),
    Repo: ({ repo }) =>
      pointedSource(
        cache,
        repoIndexOf(path, cache, repo),
        DEFAULT_BRANCH,
        repo,
        Option.some(POINTER_TTL),
        headCommit(repo),
      ),
    Command: (command) =>
      Effect.flatMap(toolVersion(command), (version) =>
        pointedSource(
          cache,
          globalIndexOf(path, cache, command.name),
          version,
          command.repo,
          Option.none(),
          tagCommit(
            command.repo,
            Option.match(command.tag, {
              onNone: () => toolTags(version),
              onSome: (template) => tagsFromTemplate(template, version),
            }),
          ),
        ),
      ),
    Tag: ({ repo, tag }) => tagSource(cache, repo, tag),
  });

const pathOf = (path: Path.Path, cache: string, source: Source) =>
  Option.match(source.directory, {
    onNone: () => entryOf(path, cache, source),
    onSome: (directory) => path.join(entryOf(path, cache, source), directory),
  });

const prune = Effect.fnUntraced(function* (directory: string, stop: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  for (
    let current = directory;
    current.startsWith(`${stop}${path.sep}`);
    current = path.dirname(current)
  ) {
    const entries = yield* fs
      .readDirectory(current)
      .pipe(Effect.orElseSucceed(() => [""]));
    if (entries.length > 0) return;
    const removed = yield* fs.remove(current).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );
    if (!removed) return;
  }
});

const removeCopy = Effect.fnUntraced(function* (
  cache: string,
  located: Located,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const entry = entryOf(path, cache, located);
  const marker = usedOf(path, cache, located);
  const existed = yield* fs.exists(entry);
  yield* fs.remove(entry, { recursive: true, force: true });
  yield* fs.remove(marker, { force: true });
  yield* prune(path.dirname(entry), cache);
  yield* prune(path.dirname(marker), path.join(cache, "index", "used"));
  return existed ? [entry] : [];
});

const locatedIn = Effect.fnUntraced(function* (
  directory: string,
  skip: readonly string[] = [],
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (!(yield* fs.exists(directory))) return [];
  const found: Located[] = [];
  for (const owner of yield* fs.readDirectoryEntries(directory))
    if (owner.type === "Directory" && !skip.includes(owner.name))
      for (const entry of yield* fs.readDirectory(
        path.join(directory, owner.name),
      )) {
        const at = entry.lastIndexOf("@");
        if (at > 0)
          found.push(
            ...Option.toArray(
              Schema.decodeUnknownOption(Located)({
                repo: `${owner.name}/${entry.slice(0, at)}`,
                commit: entry.slice(at + 1),
              }),
            ),
          );
      }
  return found;
});

const OWN = ["index", ".staging"];

export const purge = Effect.fn("Cache.purge")(function* (cache: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (!(yield* fs.exists(cache))) return [];
  yield* touch(purgedOf(path, cache));
  const cutoff = DateTime.subtractDuration(yield* DateTime.now, COPY_TTL);
  const removed: string[] = [];
  for (const located of yield* locatedIn(cache, OWN)) {
    const marker = usedOf(path, cache, located);
    const usedAt = yield* modifiedAt(marker);
    if (Option.isNone(usedAt)) yield* touch(marker);
    else if (DateTime.isLessThan(usedAt.value, cutoff))
      removed.push(...(yield* removeCopy(cache, located)));
  }
  for (const kind of ["npm", "tag", "global"]) {
    const index = path.join(cache, "index", kind);
    if (!(yield* fs.exists(index))) continue;
    for (const file of yield* fs.readDirectory(index, { recursive: true })) {
      if (!file.endsWith(".json")) continue;
      const indexed = path.join(index, file);
      const recorded = yield* read(Recorded, indexed);
      if (
        Option.isSome(recorded) &&
        !(yield* fs.exists(entryOf(path, cache, copyOf(recorded.value))))
      ) {
        yield* fs.remove(indexed);
        yield* prune(path.dirname(indexed), index);
        removed.push(indexed);
      }
    }
  }
  const used = path.join(cache, "index", "used");
  const settled = DateTime.subtractDuration(yield* DateTime.now, STAGING_TTL);
  for (const located of yield* locatedIn(used)) {
    const marker = usedOf(path, cache, located);
    const usedAt = yield* modifiedAt(marker);
    if (
      Option.isSome(usedAt) &&
      DateTime.isLessThan(usedAt.value, settled) &&
      !(yield* fs.exists(entryOf(path, cache, located)))
    ) {
      yield* removeCopy(cache, located);
      removed.push(marker);
    }
  }
  for (const owner of yield* fs.readDirectoryEntries(cache))
    if (owner.type === "Directory" && !OWN.includes(owner.name))
      yield* prune(path.join(cache, owner.name), cache);
  return removed;
});

const purgeDaily = Effect.fnUntraced(function* (cache: string) {
  const path = yield* Path.Path;
  const purgedAt = yield* modifiedAt(purgedOf(path, cache));
  if (
    Option.isNone(purgedAt) ||
    DateTime.isGreaterThanOrEqualTo(
      yield* DateTime.now,
      DateTime.addDuration(purgedAt.value, PURGE_INTERVAL),
    )
  )
    yield* purge(cache);
});

export const purgeAll = Effect.fn("Cache.purgeAll")(function* (cache: string) {
  const fs = yield* FileSystem.FileSystem;
  if (!(yield* fs.exists(cache))) return [];
  yield* fs.remove(cache, { recursive: true });
  return [cache];
});

export const forget = Effect.fn("Cache.forget")(function* (
  cache: string,
  ref: Ref,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = indexOf(path, cache, ref);
  if (!(yield* fs.exists(file))) return [];
  const recorded = yield* read(Recorded, file);
  yield* fs.remove(file);
  yield* prune(path.dirname(file), path.join(cache, "index"));
  return [
    file,
    ...(Option.isSome(recorded)
      ? yield* removeCopy(cache, copyOf(recorded.value))
      : []),
  ];
});

export const materialize = Effect.fn("Cache.materialize")(function* (
  cache: string,
  ref: Ref,
) {
  const path = yield* Path.Path;
  const source = yield* sourceOf(path, cache, ref);
  yield* touch(usedOf(path, cache, source)).pipe(Effect.ignore);
  yield* ensureEntry(cache, source);
  yield* purgeDaily(cache).pipe(Effect.ignore);
  return pathOf(path, cache, source);
});

export interface Status {
  readonly version: string;
  readonly path: Option.Option<string>;
}

const cachedPath = Effect.fnUntraced(function* (
  cache: string,
  source: Option.Option<Source>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (Option.isNone(source)) return Option.none<string>();
  const located = pathOf(path, cache, source.value);
  return (yield* fs.exists(located)) ? Option.some(located) : Option.none();
});

const pointed = Effect.fnUntraced(function* (
  cache: string,
  file: string,
  repo: Repo,
  version: string,
) {
  const pointer = yield* read(Pointer, file);
  return yield* cachedPath(
    cache,
    Option.map(
      yield* fresh(pointer, repo, version, Option.none()),
      (located): Source => ({ ...located, directory: Option.none() }),
    ),
  );
});

const indexedStatus = Effect.fnUntraced(function* (
  cache: string,
  indexOf: (path: Path.Path) => string,
  version: string,
) {
  const path = yield* Path.Path;
  return {
    version,
    path: yield* cachedPath(cache, yield* read(Indexed, indexOf(path))),
  };
});

const npmStatus = (cache: string, target: PnpmLock.Package, version: string) =>
  indexedStatus(cache, (path) => npmIndexOf(path, cache, target), version);

export const status = Effect.fnUntraced(function* (cache: string, ref: Ref) {
  const path = yield* Path.Path;
  return yield* Match.valueTags(ref, {
    Lock: ({ name, package: target }) =>
      npmStatus(
        cache,
        target,
        name === target.name
          ? target.version
          : `${target.name}@${target.version}`,
      ),
    NpmGlobal: ({ package: target }) =>
      npmStatus(cache, target, target.version),
    Release: ({ package: target }) => npmStatus(cache, target, target.version),
    Bundled: ({ package: target }) => npmStatus(cache, target, target.version),
    Repo: ({ repo }) =>
      Effect.map(
        pointed(cache, repoIndexOf(path, cache, repo), repo, DEFAULT_BRANCH),
        (found) => ({ version: "default branch", path: found }),
      ),
    Command: (command) =>
      toolVersion(command).pipe(
        Effect.flatMap((version) =>
          Effect.map(
            pointed(
              cache,
              globalIndexOf(path, cache, command.name),
              command.repo,
              version,
            ),
            (found) => ({ version, path: found }),
          ),
        ),
        Effect.catchTag("SourceNotFoundError", () =>
          Effect.succeed<Status>({
            version: "not installed",
            path: Option.none(),
          }),
        ),
      ),
    Tag: ({ repo, tag }) =>
      indexedStatus(cache, (path) => tagIndexOf(path, cache, repo, tag), tag),
  });
});

export const repos = Effect.fn("Cache.repos")(function* (cache: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const index = path.join(cache, "index", "repo");
  if (!(yield* fs.exists(index))) return [];
  const pointers = yield* Effect.forEach(
    (yield* fs.readDirectory(index, { recursive: true })).filter((file) =>
      file.endsWith(".json"),
    ),
    (file) => read(Pointer, path.join(index, file)),
  );
  return pointers.flatMap((pointer) =>
    Option.toArray(Option.map(pointer, ({ current }) => current.repo)),
  );
});
