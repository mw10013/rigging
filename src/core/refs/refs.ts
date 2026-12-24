import * as Match from "effect/Match";
import * as Option from "effect/Option";

import * as PnpmLock from "./pnpm-lock.ts";
import { Repo, tagFromTemplate } from "./source.ts";

interface Global {
  readonly repo: string;
  readonly command: readonly [string, ...string[]];
  readonly tagTemplate: string;
}

export const GLOBALS: Readonly<Record<string, Global>> = {
  blood: {
    repo: "anomalyco/blood",
    command: ["blood", "--version"],
    tagTemplate: "v{version}",
  },
  t3code: {
    repo: "pingdotgg/t3code",
    command: ["t3", "--version"],
    tagTemplate: "v{version}",
  },
};

export interface Override {
  readonly repo?: string;
  readonly tag?: string;
  readonly directory?: string;
}

export const OVERRIDES: Readonly<Record<string, Override>> = {
  "chrome-devtools-mcp": { tag: "chrome-devtools-mcp-v{version}" },
};

export type Ref =
  | {
      readonly _tag: "Lock";
      readonly name: string;
      readonly package: PnpmLock.Package;
    }
  | { readonly _tag: "NpmGlobal"; readonly package: PnpmLock.Package }
  /** An npm package at a version named on the command line, which the project need not use. */
  | { readonly _tag: "Release"; readonly package: PnpmLock.Package }
  | {
      readonly _tag: "Bundled";
      readonly package: PnpmLock.Package;
      readonly bundler: PnpmLock.Package;
    }
  | { readonly _tag: "Repo"; readonly repo: Repo }
  | {
      readonly _tag: "Command";
      readonly name: string;
      readonly repo: Repo;
      readonly command: readonly [string, ...string[]];
      readonly tagTemplate: string;
    }
  | {
      readonly _tag: "Tag";
      readonly name: string;
      readonly repo: Repo;
      readonly tag: string;
    };

/** A repository at a fixed tag, from the project's `package.json` `rigging.refs`. */
export interface ProjectRef {
  readonly repo: Repo;
  readonly tag: string;
}

export interface Candidate {
  readonly name: string;
  readonly version: string;
  readonly dependents: readonly string[];
}

export type Resolution =
  | {
      readonly _tag: "Found";
      readonly ref: Ref;
      readonly others: readonly PnpmLock.Install[];
    }
  | {
      readonly _tag: "Ambiguous";
      readonly name: string;
      readonly candidates: readonly Candidate[];
    }
  | {
      readonly _tag: "Missing";
      readonly name: string;
      readonly available: readonly string[];
    };

export interface Context {
  readonly project: Option.Option<PnpmLock.Project>;
  readonly npmGlobals: readonly PnpmLock.Package[];
  /** Each direct dependency's `bundledVersions`, by the name the importer declares. */
  readonly bundles: ReadonlyMap<string, ReadonlyMap<string, string>>;
  /** The nearest `package.json`'s `rigging.refs`, by name. */
  readonly projectRefs: ReadonlyMap<string, ProjectRef>;
  readonly cachedRepos: readonly Repo[];
}

export const nameOf = (ref: Ref) =>
  Match.valueTags(ref, {
    Lock: ({ name }) => name,
    NpmGlobal: ({ package: target }) => target.name,
    Release: ({ package: target }) => target.name,
    Bundled: ({ package: target }) => target.name,
    Repo: ({ repo }) => repo,
    Command: ({ name }) => name,
    Tag: ({ name }) => name,
  });

const normalize = (name: string) =>
  name.toLowerCase().replaceAll(/[^a-z0-9]/gu, "");

export const cachedRepo = (context: Context, repo: Repo) =>
  Option.fromNullishOr(
    context.cachedRepos.find(
      (cached) => cached.toLowerCase() === repo.toLowerCase(),
    ),
  );

export const namesRepo = (name: string, repo: string) => {
  const wanted = normalize(name);
  const [owner = "", short = ""] = repo.split("/");
  return wanted === normalize(short) || wanted === normalize(owner + short);
};

const projectRef = (context: Context, name: string): Option.Option<Ref> =>
  Option.map(
    Option.fromNullishOr(context.projectRefs.get(name)),
    ({ repo, tag }) => ({ _tag: "Tag", name, repo, tag }),
  );

const globalRef = (name: string): Option.Option<Ref> =>
  Option.map(Option.fromNullishOr(GLOBALS[name]), (global) => ({
    _tag: "Command",
    name,
    repo: Repo.make(global.repo),
    command: global.command,
    tagTemplate: global.tagTemplate,
  }));

export const toolAt = (
  { name, repo, tagTemplate }: Extract<Ref, { readonly _tag: "Command" }>,
  version: string,
): Ref => ({
  _tag: "Tag",
  name,
  repo,
  tag: tagFromTemplate(tagTemplate, version),
});

const found = (
  ref: Ref,
  others: readonly PnpmLock.Install[] = [],
): Resolution => ({ _tag: "Found", ref, others });

const directRef = (
  context: Context,
  name: string,
  target: PnpmLock.Package,
): Ref => {
  const bundled = context.bundles.get(name)?.get(name);
  return target.name === name || bundled === undefined
    ? { _tag: "Lock", name, package: target }
    : {
        _tag: "Bundled",
        package: { name, version: bundled },
        bundler: target,
      };
};

const bundledIn = (
  context: Context,
  name: string,
): Option.Option<Resolution> => {
  const bundlers = Option.match(context.project, {
    onNone: () => [],
    onSome: (project) =>
      [...project.direct].flatMap(([declared, target]) => {
        const version = context.bundles.get(declared)?.get(name);
        return version === undefined ? [] : [{ version, bundler: target }];
      }),
  });
  const [first] = bundlers;
  if (first === undefined) return Option.none();
  if (bundlers.every(({ version }) => version === first.version))
    return Option.some(
      found(
        {
          _tag: "Bundled",
          package: { name, version: first.version },
          bundler: first.bundler,
        },
        Option.match(context.project, {
          onNone: () => [],
          onSome: (project) =>
            (project.installs.get(name) ?? []).filter(
              ({ version }) => version !== first.version,
            ),
        }),
      ),
    );
  return Option.some({
    _tag: "Ambiguous",
    name,
    candidates: bundlers.map(({ version, bundler }) => ({
      name,
      version,
      dependents: [`${bundler.name}@${bundler.version}`],
    })),
  });
};

const exact = (context: Context, name: string): Option.Option<Resolution> => {
  if (Option.isSome(context.project)) {
    if (!context.project.value.direct.has(name)) {
      const bundled = bundledIn(context, name);
      if (Option.isSome(bundled)) return bundled;
    }
    const choice = PnpmLock.choose(context.project.value, name);
    if (choice._tag === "Primary") {
      const ref = directRef(context, name, choice.package);
      return Option.some(found(ref, ref._tag === "Lock" ? choice.others : []));
    }
    if (choice._tag === "Several")
      return Option.some({
        _tag: "Ambiguous",
        name,
        candidates: choice.installs.map((install) => ({ name, ...install })),
      });
  }
  const declared = projectRef(context, name);
  if (Option.isSome(declared)) return Option.some(found(declared.value));
  const global = globalRef(name);
  if (Option.isSome(global)) return Option.some(found(global.value));
  const npm = context.npmGlobals.find((installed) => installed.name === name);
  if (npm !== undefined)
    return Option.some(found({ _tag: "NpmGlobal", package: npm }));
  const repos = context.cachedRepos.filter((repo) => namesRepo(name, repo));
  const [only, ...rest] = repos;
  if (only === undefined) return Option.none();
  if (rest.length === 0)
    return Option.some(found({ _tag: "Repo", repo: only }));
  return Option.some({
    _tag: "Ambiguous",
    name,
    candidates: repos.map((repo) => ({
      name: repo,
      version: "default branch",
      dependents: [],
    })),
  });
};

const unscoped = (name: string) =>
  name.startsWith("@") ? name.slice(name.indexOf("/") + 1) : name;

const candidatesOf = (context: Context, name: string): Candidate[] => [
  ...Option.match(context.project, {
    onNone: () => [],
    onSome: (project) =>
      (project.installs.get(name) ?? []).map((install) => ({
        name,
        ...install,
      })),
  }),
  ...context.npmGlobals
    .filter((installed) => installed.name === name)
    .map((installed) => ({ ...installed, dependents: ["global npm"] })),
];

const projectNames = (context: Context) =>
  Option.match(context.project, {
    onNone: () => [],
    onSome: (project) => [...project.direct.keys(), ...project.installs.keys()],
  });

const directNames = (context: Context) =>
  Option.match(context.project, {
    onNone: () => [],
    onSome: (project) => [...project.direct.keys()],
  });

const missing = (context: Context, name: string): Resolution => ({
  _tag: "Missing",
  name,
  available: [
    ...new Set([
      ...directNames(context),
      ...context.projectRefs.keys(),
      ...Object.keys(GLOBALS),
      ...context.npmGlobals.map((installed) => installed.name),
      ...context.cachedRepos,
      ...[...context.bundles.values()].flatMap((bundled) => [
        ...bundled.keys(),
      ]),
    ]),
  ].toSorted(),
});

export const resolve = (context: Context, name: string): Resolution =>
  Option.getOrElse(exact(context, name), (): Resolution => {
    const matches = [
      ...new Set([
        ...projectNames(context),
        ...context.npmGlobals.map((installed) => installed.name),
      ]),
    ].filter((other) => other !== name && unscoped(other) === name);
    const [only, ...rest] = matches;
    if (only !== undefined && rest.length === 0)
      return Option.getOrElse(exact(context, only), () =>
        missing(context, name),
      );
    if (only !== undefined)
      return {
        _tag: "Ambiguous",
        name,
        candidates: matches.flatMap((match) => candidatesOf(context, match)),
      };
    return missing(context, name);
  });

export const all = (context: Context): readonly Ref[] => [
  ...Option.match(context.project, {
    onNone: () => [],
    onSome: (project) =>
      [...project.direct]
        .toSorted(([a], [b]) => a.localeCompare(b))
        .map(([name, target]) => directRef(context, name, target)),
  }),
  ...[...context.projectRefs.keys()]
    .toSorted()
    .flatMap((name) => Option.toArray(projectRef(context, name))),
  ...Object.keys(GLOBALS)
    .filter((name) => !context.projectRefs.has(name))
    .flatMap((name) => Option.toArray(globalRef(name))),
  ...context.npmGlobals.map((installed): Ref => ({
    _tag: "NpmGlobal",
    package: installed,
  })),
  ...context.cachedRepos.map((repo): Ref => ({ _tag: "Repo", repo })),
];

export interface Versioned {
  readonly name: string;
  readonly version: string;
}

/** `name@version` or `name@dist-tag`; a leading `@` starts a scope, not a version. */
export const versioned = (argument: string): Option.Option<Versioned> => {
  const at = argument.lastIndexOf("@");
  return at > 0
    ? Option.some({
        name: argument.slice(0, at),
        version: argument.slice(at + 1),
      })
    : Option.none();
};

export type NpmName =
  | {
      readonly _tag: "Npm";
      readonly name: string;
      readonly locked: Option.Option<string>;
    }
  | { readonly _tag: "NotNpm"; readonly ref: Ref }
  | {
      readonly _tag: "Ambiguous";
      readonly name: string;
      readonly candidates: readonly Candidate[];
    };

const npm = (
  name: string,
  locked: Option.Option<string> = Option.none(),
): NpmName => ({ _tag: "Npm", name, locked });

/** The npm package a name means, resolved as `resolve` does; a name nothing matches is taken as given. */
export const npmName = (context: Context, name: string): NpmName =>
  Match.valueTags(resolve(context, name), {
    Found: ({ ref }) =>
      Match.valueTags(ref, {
        Lock: ({ package: target }) =>
          npm(target.name, Option.some(target.version)),
        Bundled: ({ package: target }) =>
          npm(target.name, Option.some(target.version)),
        NpmGlobal: ({ package: target }) => npm(target.name),
        Release: ({ package: target }) => npm(target.name),
        Repo: (): NpmName => ({ _tag: "NotNpm", ref }),
        Command: (): NpmName => ({ _tag: "NotNpm", ref }),
        Tag: (): NpmName => ({ _tag: "NotNpm", ref }),
      }),
    Ambiguous: (ambiguous): NpmName => {
      const [first, ...rest] = ambiguous.candidates;
      return first !== undefined &&
        rest.every((candidate) => candidate.name === first.name)
        ? npm(first.name)
        : ambiguous;
    },
    Missing: () => npm(name),
  });
