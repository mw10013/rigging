import * as Argument from "effect/cli/Argument";
import * as CliError from "effect/cli/CliError";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Match from "effect/Match";
import * as Option from "effect/Option";

import * as Cache from "./cache.ts";
import * as Context from "./context.ts";
import type * as PnpmLock from "./pnpm-lock.ts";
import * as Refs from "./refs.ts";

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

const path = Command.make(
  "path",
  {
    name: Argument.String("name").pipe(
      Argument.withDescription(
        "A package name from the project's lock, a global tool, or the part of a scoped name after the slash",
      ),
    ),
    project,
  },
  Effect.fn("Refs.path")(function* ({ name, project }) {
    const context = yield* Context.load(project).pipe(userError);
    yield* Match.valueTags(Refs.resolve(context, name), {
      Found: ({ ref, others }) =>
        Effect.gen(function* () {
          const cache = yield* Cache.root;
          const located = yield* Cache.materialize(cache, ref).pipe(userError);
          if (ref._tag === "Bundled")
            yield* Console.error(
              `${ref.package.name} ${ref.package.version} bundled in ${bundlerOf(ref)}`,
            );
          yield* alsoInLock(others);
          yield* Console.log(located);
        }),
      Ambiguous: ({ candidates }) =>
        fail(
          [
            `${name} is ambiguous here:`,
            ...candidates.map(
              (candidate) =>
                `  ${candidate.name} ${candidate.version}${via(candidate.dependents)}`,
            ),
          ].join("\n"),
        ),
      Missing: ({ available }) =>
        fail(`no ref named ${name}; available: ${available.join(", ")}`),
    });
  }, Effect.provide(FetchHttpClient.layer)),
).pipe(
  Command.withShortDescription("Print the path of a ref's source"),
  Command.withDescription(
    "Resolve the name to the exact version the project uses, download that source into the shared cache if it is not there yet, and print its absolute path. A package resolves from the project's pnpm-lock.yaml: the workspace package's direct dependency first, then a version a direct dependency's bundledVersions names (an alias such as vite resolves this way too), then the lock's one version of a transitive package. Next a repository at a tag that the project's package.json declares under rigging.refs. A tool resolves from the global table or vp's global npm installs.",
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
      command: "vp exec rigging refs path cloudflare-docs",
      description: "Print the Cloudflare docs source, refreshed daily",
    },
  ]),
);

const origin = (ref: Refs.Ref) =>
  Match.valueTags(ref, {
    Lock: () => "lock",
    NpmGlobal: () => "global npm",
    Bundled: (bundled) => `bundled in ${bundlerOf(bundled)}`,
    Branch: () => "global",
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
    "List the workspace package's direct dependencies, the refs its package.json declares and every global ref: name, version, origin (lock, package.json, global npm, global) and the cached path, or not downloaded. Reads the lock, the installed manifests and the cache; downloads no source.",
  ),
  Command.withExamples([
    {
      command: "vp exec rigging refs list",
      description: "Show which refs the project has and which are cached",
    },
  ]),
);

export const command = Command.make("refs").pipe(
  Command.withDescription(
    "Source code of the project's dependencies and shared tools, at the exact versions in use, kept in $XDG_CACHE_HOME/rigging/refs/v1 (default ~/.cache/rigging/refs/v1).",
  ),
  Command.withSubcommands([path, list]),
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
