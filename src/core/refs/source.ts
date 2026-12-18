import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

export const Repo = Schema.String.check(
  Schema.isPattern(/^(?!\.\.?\/)[\w.-]+\/(?!\.\.?$)[\w.-]+$/u),
).pipe(Schema.brand("Repo"));
export type Repo = typeof Repo.Type;

export const Commit = Schema.String.check(
  Schema.isPattern(/^[0-9a-f]{40}$/u),
).pipe(Schema.brand("Commit"));
export type Commit = typeof Commit.Type;

export interface Source {
  readonly repo: Repo;
  readonly commit: Commit;
  readonly directory: Option.Option<string>;
}

const GITHUB_URL =
  /^(?:git\+)?(?:(?:https?|ssh|git):\/\/)?(?:[^@/]+@)?github\.com[:/](?<owner>[\w.-]+)\/(?<name>[\w.-]+?)(?:\.git)?\/?(?:#.*)?$/u;
const GITHUB_SHORTHAND =
  /^(?:github:)?(?<owner>[\w.-]+)\/(?<name>[\w.-]+?)(?:\.git)?(?:#.*)?$/u;

export const repoOf = (url: string): Option.Option<Repo> => {
  const groups = (GITHUB_URL.exec(url) ?? GITHUB_SHORTHAND.exec(url))?.groups;
  return groups?.owner === undefined || groups.name === undefined
    ? Option.none()
    : Repo.makeOption(`${groups.owner}/${groups.name}`);
};

const VERSION_TOKEN = /\d+\.\d+(?:\.\d+)?(?:-[0-9A-Za-z.-]+)?/u;

export const versionToken = (output: string): Option.Option<string> =>
  Option.fromNullishOr(VERSION_TOKEN.exec(output)?.[0]);

export const tagsFromTemplate = (template: string, version: string) => [
  template.replaceAll("{version}", version),
];

export const packageTags = (name: string, version: string) => [
  `${name}@${version}`,
  `v${version}`,
  version,
];

export const toolTags = (version: string) => [`v${version}`, version];

export const commitOfTag = (
  lsRemote: string,
  candidates: readonly string[],
): Option.Option<Commit> => {
  const refs = new Map(
    lsRemote
      .split("\n")
      .map((line) => line.split("\t"))
      .flatMap(([commit, ref]) =>
        commit === undefined || ref === undefined ? [] : [[ref, commit]],
      ),
  );
  for (const tag of candidates) {
    const commit =
      refs.get(`refs/tags/${tag}^{}`) ?? refs.get(`refs/tags/${tag}`);
    if (commit !== undefined) return Commit.makeOption(commit);
  }
  return Option.none();
};
