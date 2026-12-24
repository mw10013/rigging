import * as Argument from "effect/cli/Argument";
import * as CliError from "effect/cli/CliError";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as Console from "effect/Console";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Match from "effect/Match";
import * as Option from "effect/Option";

import * as Cache from "./cache.ts";
import * as Context from "./context.ts";
import * as GitHub from "./github.ts";
import type * as PnpmLock from "./pnpm-lock.ts";
import * as Refs from "./refs.ts";
import { Repo } from "./source.ts";

const userError = Effect.mapError(
  (cause: { readonly message: string }) =>
    new CliError.UserError({ cause, userMessage: cause.message }),
);

const fail = (message: string) =>
  Effect.fail(new CliError.UserError({ cause: message, userMessage: message }));

const project = Flag.Directory("project", { mustExist: true }).pipe(
  Flag.withAlias("p"),
  Flag.withDescription(
    "A folder in the project; its nearest pnpm-lock.yaml and workspace package decide versions. Defaults to the current directory",
  ),
  Flag.withDefault("."),
);

const via = (dependents: readonly string[]) =>
  dependents.length === 0 ? "" : ` (via ${dependents.join(", ")})`;

const ambiguous = (name: string, candidates: readonly Refs.Candidate[]) =>
  fail(
    [
      `${name} is ambiguous here:`,
      ...candidates.map(
        (candidate) =>
          `  ${candidate.name} ${candidate.version}${via(candidate.dependents)}`,
      ),
    ].join("\n"),
  );

const report = (removed: readonly string[], none: string) =>
  removed.length === 0
    ? Console.log(none)
    : Effect.forEach(removed, (file) => Console.log(`removed ${file}`), {
        discard: true,
      });

const alsoInLock = (others: readonly PnpmLock.Install[]) =>
  others.length === 0
    ? Effect.void
    : Console.error(
        `also in lock: ${others
          .map(({ version, dependents }) => `${version}${via(dependents)}`)
          .join("; ")}`,
      );

const bundlerOf = ({
  bundler,
}: Extract<Refs.Ref, { readonly _tag: "Bundled" }>) =>
  `${bundler.name}@${bundler.version}`;

const show = Effect.fnUntraced(function* (
  ref: Refs.Ref,
  others: readonly PnpmLock.Install[],
) {
  const located = yield* Cache.materialize(yield* Cache.root, ref).pipe(
    userError,
  );
  if (ref._tag === "Bundled")
    yield* Console.error(
      `${ref.package.name} ${ref.package.version} bundled in ${bundlerOf(ref)}`,
    );
  yield* alsoInLock(others);
  yield* Console.log(located);
});

const release = Effect.fnUntraced(function* (
  context: Refs.Context,
  { name, version }: Refs.Versioned,
) {
  if (version === "")
    return yield* fail(`${name}@ needs a version or a dist-tag after the @`);
  const named = Refs.npmName(context, name);
  if (named._tag === "Ambiguous")
    return yield* ambiguous(name, named.candidates);
  if (named._tag === "NotNpm") {
    if (named.ref._tag !== "Command")
      return yield* fail(
        `${Refs.nameOf(named.ref)} is not an npm package or a global tool; a version applies only to those`,
      );
    if (!Cache.EXACT_VERSION.test(version))
      return yield* fail(
        `${name}@${version} is not an exact version, such as ${name}@1.2.3; a dist-tag applies only to npm packages`,
      );
    return {
      ref: Refs.toolAt(named.ref, version),
      line: `${name} ${version}`,
    };
  }
  const target = yield* Cache.release(named.name, version).pipe(userError);
  const notes = [
    ...(target.version === version ? [] : [version]),
    ...Option.toArray(
      Option.map(named.locked, (locked) => `lock has ${locked}`),
    ),
  ];
  const ref: Refs.Ref = { _tag: "Release", package: target };
  return {
    ref,
    line: `${target.name} ${target.version}${notes.length === 0 ? "" : ` (${notes.join("; ")})`}`,
  };
});

const SEARCH_EXACT = 10;
const SEARCH_CLOSEST = 5;

const repositoryLine = (repository: GitHub.Repository) =>
  [
    `  ${repository.full_name}`,
    `★${String(repository.stargazers_count)}`,
    (repository.description ?? "").replaceAll(/\s+/gu, " ").trim(),
  ]
    .filter((cell) => cell !== "")
    .join("  ");

const missing = (name: string, available: readonly string[]) =>
  GitHub.search(name).pipe(
    Effect.map((repositories) => {
      const exact = repositories
        .filter((repository) => Refs.namesRepo(name, repository.full_name))
        .toSorted((a, b) => b.stargazers_count - a.stargazers_count)
        .slice(0, SEARCH_EXACT);
      const shown =
        exact.length > 0 ? exact : repositories.slice(0, SEARCH_CLOSEST);
      return shown.length === 0
        ? `no ref named ${name}, and no GitHub repository matches it; available: ${available.join(", ")}`
        : [
            exact.length > 0
              ? `no ref named ${name}; GitHub repositories named ${name}:`
              : `no ref named ${name}, and no GitHub repository has that name; the closest:`,
            ...shown.map(repositoryLine),
            "Run `rigging refs path <owner>/<repo>` with the one the user means.",
          ].join("\n");
    }),
    Effect.catch((error) =>
      Effect.succeed(
        `no ref named ${name}; available: ${available.join(", ")}\nGitHub search failed: ${error.message}`,
      ),
    ),
    Effect.flatMap(fail),
  );

const path = Command.make(
  "path",
  {
    name: Argument.String("name").pipe(
      Argument.withDescription(
        "A package name from the project's lock, a global tool, a GitHub <owner>/<repo>, a cached repository's name, or the part of a scoped name after the slash. An npm package takes @<version> or @<dist-tag> to pick a release the project need not use; a global tool takes @<version>",
      ),
    ),
    project,
  },
  Effect.fn("Refs.path")(function* ({ name, project }) {
    const context = yield* Context.load(project).pipe(userError);
    const slug = Repo.makeOption(name);
    if (Option.isSome(slug)) {
      const cached = Refs.cachedRepo(context, slug.value);
      const repo = Option.isSome(cached)
        ? cached.value
        : yield* GitHub.canonical(slug.value).pipe(userError);
      return yield* show({ _tag: "Repo", repo }, []);
    }
    const requested = Refs.versioned(name);
    if (Option.isSome(requested)) {
      const { ref, line } = yield* release(context, requested.value);
      const located = yield* Cache.materialize(yield* Cache.root, ref).pipe(
        userError,
      );
      yield* Console.error(line);
      return yield* Console.log(located);
    }
    yield* Match.valueTags(Refs.resolve(context, name), {
      Found: ({ ref, others }) => show(ref, others),
      Ambiguous: ({ candidates }) => ambiguous(name, candidates),
      Missing: ({ available }) => missing(name, available),
    });
  }, Effect.provide(FetchHttpClient.layer)),
).pipe(
  Command.withShortDescription("Print the path of a ref's source"),
  Command.withDescription(
    "Resolve the name to the exact version the project uses, download that source into the shared cache if it is not there yet, and print its absolute path. A package resolves from the project's pnpm-lock.yaml: the workspace package's direct dependency first, then a version a direct dependency's bundledVersions names (an alias such as vite resolves this way too), then the lock's one version of a transitive package. Next a repository at a tag that the project's package.json declares under rigging.refs. A tool resolves from the global table or vp's global npm installs. A GitHub <owner>/<repo> resolves to its default branch, checked daily; once cached, its name alone resolves too. When nothing matches, path lists the GitHub repositories with that name and downloads nothing. With <name>@<version> or <name>@<dist-tag> (such as latest), path gives that npm release instead of the lock's, even for a package the project lacks, and prints on stderr the version it chose and the lock's. A global tool takes <name>@<version> too, installed or not, but no dist-tag. It leaves package.json and the lock alone, so an agent can read a release before upgrading to it.",
  ),
  Command.withExamples([
    {
      command: "vp exec rigging refs path effect",
      description: "Print the folder of the Effect source the project uses",
    },
    {
      command: "vp exec rigging refs path platform-node",
      description: "Resolve @effect/platform-node by its unscoped name",
    },
    {
      command: "vp exec rigging refs path effect@latest",
      description:
        "Print the folder of Effect's latest release, to compare with the version in use before upgrading",
    },
    {
      command: "vp exec rigging refs path blood@0.0.21",
      description:
        "Print the folder of a global tool's source at a version that need not be installed",
    },
    {
      command: "vp exec rigging refs path cloudflare/cloudflare-docs",
      description:
        "Print the Cloudflare docs source at its default branch, refreshed daily",
    },
  ]),
);

const origin = (ref: Refs.Ref) =>
  Match.valueTags(ref, {
    Lock: () => "lock",
    NpmGlobal: () => "global npm",
    Release: () => "requested",
    Bundled: (bundled) => `bundled in ${bundlerOf(bundled)}`,
    Repo: () => "cached",
    Command: () => "global",
    Tag: () => "package.json",
  });

const list = Command.make(
  "list",
  { project },
  Effect.fn("Refs.list")(function* ({ project }) {
    const context = yield* Context.load(project).pipe(userError);
    const cache = yield* Cache.root;
    const rows = yield* Effect.forEach(Refs.all(context), (ref) =>
      Effect.map(Cache.status(cache, ref), (status) => [
        Refs.nameOf(ref),
        status.version,
        origin(ref),
        Option.getOrElse(status.path, () => "not downloaded"),
      ]),
    ).pipe(userError);
    const widths = [0, 1, 2].map((column) =>
      Math.max(...rows.map((row) => row[column]?.length ?? 0)),
    );
    for (const row of rows)
      yield* Console.log(
        row
          .map((cell, column) => cell.padEnd(widths[column] ?? 0))
          .join("  ")
          .trimEnd(),
      );
  }, Effect.provide(FetchHttpClient.layer)),
).pipe(
  Command.withShortDescription("List the project's refs and their cache state"),
  Command.withDescription(
    "List the workspace package's direct dependencies, the refs its package.json declares, every global ref and every cached repository: name, version, origin (lock, package.json, global npm, global, cached) and the cached path, or not downloaded. Reads the lock, the installed manifests and the cache; downloads no source.",
  ),
  Command.withExamples([
    {
      command: "vp exec rigging refs list",
      description: "Show which refs the project has and which are cached",
    },
  ]),
);

const COPY_TTL_TEXT = `${String(Duration.toDays(Cache.COPY_TTL))} days`;

const purge = Command.make(
  "purge",
  {
    all: Flag.Boolean("all").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Delete the whole cache, every copy and index"),
    ),
  },
  Effect.fn("Refs.purge")(function* ({ all }) {
    const cache = yield* Cache.root;
    if (all)
      return yield* report(
        yield* Cache.purgeAll(cache).pipe(userError),
        `nothing to purge: ${cache} does not exist`,
      );
    yield* report(
      yield* Cache.purge(cache).pipe(userError),
      `nothing to purge: every cached copy was used in the last ${COPY_TTL_TEXT}`,
    );
  }),
).pipe(
  Command.withShortDescription(
    `Delete cached copies unused for ${COPY_TTL_TEXT}`,
  ),
  Command.withDescription(
    `Delete every cached copy that no \`path\` has used for ${COPY_TTL_TEXT}, then the package, tag and tool entries whose copies are gone, and print each path removed. A cached repository stays known and downloads again on its next \`path\`. \`path\` runs this purge itself at most once a day. --all deletes the whole cache.`,
  ),
  Command.withExamples([
    {
      command: "vp exec rigging refs purge",
      description: `Delete copies unused for ${COPY_TTL_TEXT}`,
    },
    {
      command: "vp exec rigging refs purge --all",
      description: "Delete the whole cache",
    },
  ]),
);

const forget = Command.make(
  "forget",
  {
    name: Argument.String("name").pipe(
      Argument.withDescription(
        "A name `path` takes: a package, a package at @<version> or @<dist-tag>, a global tool or one at @<version>, a project ref, a cached repository or its <owner>/<repo>",
      ),
    ),
    project,
  },
  Effect.fn("Refs.forget")(function* ({ name, project }) {
    const context = yield* Context.load(project).pipe(userError);
    const slug = Repo.makeOption(name);
    const requested = Refs.versioned(name);
    const ref: Refs.Ref = Option.isSome(slug)
      ? {
          _tag: "Repo",
          repo: Option.getOrElse(
            Refs.cachedRepo(context, slug.value),
            () => slug.value,
          ),
        }
      : Option.isSome(requested)
        ? (yield* release(context, requested.value)).ref
        : yield* Match.valueTags(Refs.resolve(context, name), {
            Found: ({ ref }) => Effect.succeed(ref),
            Ambiguous: ({ candidates }) => ambiguous(name, candidates),
            Missing: ({ available }) =>
              fail(`no ref named ${name}; available: ${available.join(", ")}`),
          });
    yield* report(
      yield* Cache.forget(yield* Cache.root, ref).pipe(userError),
      `nothing cached for ${name}`,
    );
  }, Effect.provide(FetchHttpClient.layer)),
).pipe(
  Command.withShortDescription("Delete what the cache holds for a ref"),
  Command.withDescription(
    "Resolve the name as `path` does, without asking GitHub (a dist-tag still asks npm for its version), then delete its cache entry and the copy it names, and print each path removed. The next `path` resolves and downloads it again. A forgotten repository's name no longer resolves until `path <owner>/<repo>` fetches it again. Packages released together share one copy, so forgetting one removes the others' copy too.",
  ),
  Command.withExamples([
    {
      command: "vp exec rigging refs forget executor",
      description: "Forget a cached repository and delete its copy",
    },
    {
      command: "vp exec rigging refs forget effect@4.3.0",
      description:
        "Forget the Effect 4.3.0 copy read before an upgrade, keeping the lock's",
    },
  ]),
);

export const command = Command.make("refs").pipe(
  Command.withDescription(
    "Source code of the project's dependencies and shared tools, at the exact versions in use, kept in $XDG_CACHE_HOME/rigging/refs/v1 (default ~/.cache/rigging/refs/v1).",
  ),
  Command.withSubcommands([path, list, purge, forget]),
  Command.withExamples([
    {
      command: "vp exec rigging refs path effect",
      description: "Print the folder of the Effect source the project uses",
    },
    {
      command: "vp exec rigging refs list",
      description: "List every ref and whether it is cached",
    },
  ]),
);
