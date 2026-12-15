import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const References = Schema.Record(Schema.String, Schema.String);
const Specified = Schema.Record(
  Schema.String,
  Schema.Struct({ version: Schema.String }),
);

export const Lockfile = Schema.Struct({
  lockfileVersion: Schema.Literal("9.0"),
  importers: Schema.Record(
    Schema.String,
    Schema.Struct({
      dependencies: Schema.optional(Specified),
      devDependencies: Schema.optional(Specified),
      optionalDependencies: Schema.optional(Specified),
    }),
  ),
  packages: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
  snapshots: Schema.optional(
    Schema.Record(
      Schema.String,
      Schema.Struct({
        dependencies: Schema.optional(References),
        optionalDependencies: Schema.optional(References),
      }),
    ),
  ),
});
export type Lockfile = typeof Lockfile.Type;

export interface Package {
  readonly name: string;
  readonly version: string;
}

export interface Install {
  readonly version: string;
  readonly dependents: readonly string[];
}

export interface Project {
  readonly direct: ReadonlyMap<string, Package>;
  readonly installs: ReadonlyMap<string, readonly Install[]>;
}

export type Choice =
  | {
      readonly _tag: "Primary";
      readonly package: Package;
      readonly others: readonly Install[];
    }
  | { readonly _tag: "Several"; readonly installs: readonly Install[] }
  | { readonly _tag: "Absent" };

const withoutPeers = (reference: string) => reference.split("(")[0] ?? "";

const packageAt = (key: string): Option.Option<Package> => {
  const at = key.indexOf("@", 1);
  const version = key.slice(at + 1);
  return at === -1 || !/^\d/u.test(version)
    ? Option.none()
    : Option.some({ name: key.slice(0, at), version });
};

export const resolveReference = (
  name: string,
  reference: string,
): Option.Option<Package> => {
  const bare = withoutPeers(reference);
  return /^\d/u.test(bare)
    ? Option.some({ name, version: bare })
    : packageAt(bare);
};

const keyOf = ({ name, version }: Package) => `${name}@${version}`;

export const importerOf = (lock: Lockfile, relative: string) => {
  const segments = relative === "" ? [] : relative.split("/");
  for (let end = segments.length; end > 0; end -= 1) {
    const candidate = segments.slice(0, end).join("/");
    if (Object.hasOwn(lock.importers, candidate)) return candidate;
  }
  return ".";
};

export const project = (lock: Lockfile, importer: string): Project => {
  const dependents = new Map<string, Set<string>>();
  const depend = (dependent: string, target: Option.Option<Package>) => {
    if (Option.isNone(target)) return;
    const key = keyOf(target.value);
    const set = dependents.get(key) ?? new Set<string>();
    set.add(dependent);
    dependents.set(key, set);
  };
  for (const [key, snapshot] of Object.entries(lock.snapshots ?? {})) {
    const owner = packageAt(withoutPeers(key));
    if (Option.isNone(owner)) continue;
    for (const [name, reference] of Object.entries({
      ...snapshot.dependencies,
      ...snapshot.optionalDependencies,
    }))
      depend(owner.value.name, resolveReference(name, reference));
  }
  const declared = (path: string) => {
    const entry = lock.importers[path];
    return Object.entries({
      ...entry?.dependencies,
      ...entry?.devDependencies,
      ...entry?.optionalDependencies,
    }).flatMap(([name, { version }]) =>
      Option.toArray(
        Option.map(
          resolveReference(name, version),
          (target) => [name, target] as const,
        ),
      ),
    );
  };
  for (const path of Object.keys(lock.importers))
    for (const [, target] of declared(path)) depend(path, Option.some(target));
  const installs = new Map<string, Install[]>();
  for (const key of Object.keys(lock.packages ?? {})) {
    const found = packageAt(key);
    if (Option.isNone(found)) continue;
    const { name, version } = found.value;
    installs.set(name, [
      ...(installs.get(name) ?? []),
      { version, dependents: [...(dependents.get(key) ?? [])] },
    ]);
  }
  return { direct: new Map(declared(importer)), installs };
};

const primary = (project: Project, found: Package): Choice => ({
  _tag: "Primary",
  package: found,
  others: (project.installs.get(found.name) ?? []).filter(
    (install) => install.version !== found.version,
  ),
});

export const choose = (project: Project, name: string): Choice => {
  const direct = project.direct.get(name);
  if (direct !== undefined) return primary(project, direct);
  const installs = project.installs.get(name) ?? [];
  const [only, ...rest] = installs;
  if (only === undefined) return { _tag: "Absent" };
  return rest.length === 0
    ? primary(project, { name, version: only.version })
    : { _tag: "Several", installs };
};
