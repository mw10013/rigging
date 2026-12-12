/**
 * `rigging refs`: reading copies of dependency and tool sources. `project` follows the
 * project's dependency pins into its `refs/` folder; `global` fills a directory shared by
 * every project. `status` reads only; `sync` downloads.
 *
 * @module
 */
import * as Argument from "effect/cli/Argument";
import * as CliError from "effect/cli/CliError";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";

import * as Global from "./global.ts";
import * as Project from "./project.ts";

/** Translate operation failures at the CLI boundary; Effect renders usage errors itself. */
const userError = Effect.mapError(
  (cause: { readonly message: string }) =>
    new CliError.UserError({ cause, userMessage: cause.message }),
);

const projectNames = Object.keys(Project.sources) as Project.Reference[];

const projectInput = {
  name: Argument.Literals("name", projectNames).pipe(
    Argument.withDescription(
      `One project reference: ${projectNames.join(", ")}. Omitted selects every supported dependency the project declares`,
    ),
    Argument.optional,
  ),
  project: Flag.Directory("project", { mustExist: true }).pipe(
    Flag.withAlias("p"),
    Flag.withDescription(
      "Project directory; defaults to the current directory",
    ),
    Flag.withDefault("."),
  ),
};

const globalInput = {
  name: Argument.Literals("name", Global.names).pipe(
    Argument.withDescription(
      `One global reference: ${Global.names.join(", ")}`,
    ),
    Argument.optional,
  ),
  all: Flag.Boolean("all").pipe(
    Flag.withDescription("Every global reference"),
    Flag.withDefault(false),
  ),
  directory: Flag.String("directory").pipe(
    Flag.withDescription(
      "Global directory; overrides the directory saved in $XDG_CONFIG_HOME/rigging/refs.json",
    ),
    Flag.optional,
  ),
};

/** A name or `--all`, exactly one; anything else is a usage error shown with help. */
const selected = (
  verb: string,
  name: Option.Option<Global.GlobalName>,
  all: boolean,
) =>
  Option.isSome(name) === all
    ? Effect.fail(
        new CliError.ShowHelp({
          commandPath: ["refs", verb, "global"],
          errors: [
            new CliError.ValidationError({
              message: all
                ? "Pass a reference name or --all, not both"
                : "Pass a reference name or --all",
            }),
          ],
        }),
      )
    : Effect.succeed(
        Option.match(name, {
          onNone: () => Global.names,
          onSome: (name) => [name],
        }),
      );

const statusProject = Command.make(
  "project",
  projectInput,
  Effect.fn("Refs.statusProject")(function* ({ name, project }) {
    yield* Option.match(name, {
      onNone: () => Project.statusAll(project),
      onSome: (name) => Project.status(project, name),
    }).pipe(Effect.flatMap(Console.log), userError);
  }),
).pipe(
  Command.withShortDescription("Compare project snapshots with their pins"),
  Command.withDescription(
    "Compare each snapshot in refs/ with the project's dependency pin: ok, stale or missing. Without a name, every supported dependency the project declares. Reads only: no network, no writes.",
  ),
  Command.withExamples([
    {
      command: "vp exec rigging refs status project",
      description: "Inspect every declared dependency's snapshot",
    },
    {
      command: "vp exec rigging refs status project effect",
      description: "Inspect the Effect snapshot",
    },
  ]),
);

const statusGlobal = Command.make(
  "global",
  globalInput,
  Effect.fn("Refs.statusGlobal")(function* ({ name, all, directory }) {
    const selection = yield* selected("status", name, all);
    const root = yield* Global.directory(directory).pipe(userError);
    for (const reference of selection)
      yield* Global.status(root, reference).pipe(
        Effect.flatMap(Console.log),
        userError,
      );
  }),
).pipe(
  Command.withShortDescription("Report which global references are present"),
  Command.withDescription(
    "Report whether each global reference is present in the global directory. Reads only: no network, no writes.",
  ),
  Command.withExamples([
    {
      command: "vp exec rigging refs status global --all",
      description: "List every global reference as present or missing",
    },
  ]),
);

const syncProject = Command.make(
  "project",
  projectInput,
  Effect.fn("Refs.syncProject")(function* ({ name, project }) {
    yield* Option.match(name, {
      onNone: () => Project.syncAll(project),
      onSome: (name) => Project.sync(project, name),
    }).pipe(Effect.flatMap(Console.log), userError);
  }),
).pipe(
  Command.withShortDescription("Download sources matching the project's pins"),
  Command.withDescription(
    "Add /refs to .gitignore, create refs/ (a symlink to the main checkout's in a linked worktree), and download each dependency's release source at its exact pin. Without a name, every supported dependency the project declares. A snapshot matching its pin is reused.",
  ),
  Command.withExamples([
    {
      command: "vp exec rigging refs sync project",
      description: "Set up refs and sync every supported dependency",
    },
    {
      command: "vp exec rigging refs sync project effect",
      description:
        "Download the pinned Effect release, or reuse a matching snapshot",
    },
    {
      command: "vp exec rigging refs sync project -p /path/to/project alchemy",
      description: "Download source matching another project's Alchemy pin",
    },
  ]),
);

const syncGlobal = Command.make(
  "global",
  globalInput,
  Effect.fn("Refs.syncGlobal")(function* ({ name, all, directory }) {
    const selection = yield* selected("sync", name, all);
    const root = yield* Global.directory(directory).pipe(userError);
    if (Option.isSome(name)) {
      yield* Global.sync(root, name.value).pipe(
        Effect.flatMap(Console.log),
        userError,
      );
      return;
    }
    const failed: string[] = [];
    const synced: string[] = [];
    for (const reference of selection) {
      const result = yield* Effect.result(Global.sync(root, reference));
      if (Result.isSuccess(result)) {
        synced.push(reference);
        yield* Console.log(result.success);
      } else {
        failed.push(`${reference}: ${result.failure.message}`);
        yield* Console.error(`${reference}: failed: ${result.failure.message}`);
      }
    }
    yield* Console.log(
      [
        "",
        `Synced ${String(synced.length)} of ${String(selection.length)}: ${synced.join(", ") || "none"}`,
        ...(failed.length === 0
          ? []
          : [
              `Failed ${String(failed.length)}:`,
              ...failed.map((line) => `  ${line}`),
            ]),
      ].join("\n"),
    );
    if (failed.length > 0)
      return yield* new CliError.UserError({
        cause: failed,
        userMessage: `${String(failed.length)} global reference(s) failed to sync`,
      });
  }),
).pipe(
  Command.withShortDescription("Download global references"),
  Command.withDescription(
    "Download into the global directory, replacing the previous copy. Tool sources match the installed tool's version; docs and branch archives refresh. Only a copy rigging made, marked by .ref.json, is replaced; any other folder, symlink or file of that name is left alone. --all syncs every reference in turn, reports each outcome, and fails if any failed.",
  ),
  Command.withExamples([
    {
      command: "vp exec rigging refs sync global cloudflare-docs",
      description:
        "Replace the Cloudflare docs with a fresh production snapshot",
    },
    {
      command: "vp exec rigging refs sync global vite-plus",
      description:
        "Download source matching global Vite+; vite and vitest use its bundled versions",
    },
    {
      command: "vp exec rigging refs sync global --all --directory ~/Projects",
      description: "Sync every global reference into ~/Projects",
    },
  ]),
);

const status = Command.make("status").pipe(
  Command.withShortDescription("Inspect local reference sources; reads only"),
  Command.withSubcommands([statusProject, statusGlobal]),
);

const sync = Command.make("sync").pipe(
  Command.withShortDescription("Download reference sources"),
  Command.withSubcommands([syncProject, syncGlobal]),
);

export const command = Command.make("refs").pipe(
  Command.withDescription(
    "Reading copies of dependency and tool sources. project: the project's pinned dependencies, in its refs/ folder. global: sources every project shares, in the directory saved in $XDG_CONFIG_HOME/rigging/refs.json (default ~/.config/rigging/refs.json) or given with --directory.",
  ),
  Command.withSubcommands([status, sync]),
  Command.withExamples([
    {
      command: "vp exec rigging refs sync project",
      description: "Fetch source matching each of the project's pins",
    },
    {
      command: "vp exec rigging refs status project",
      description: "Check the local snapshots without fetching",
    },
    {
      command: "vp exec rigging refs sync global t3code",
      description: "Fetch T3 Code source matching the installed t3",
    },
  ]),
);
