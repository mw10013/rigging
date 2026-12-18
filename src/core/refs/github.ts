import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Schema from "effect/Schema";

import { Repo } from "./source.ts";

const API = "https://api.github.com";
const TIMEOUT = Duration.seconds(10);

export class RepositoryNotFoundError extends Schema.TaggedError<RepositoryNotFoundError>()(
  "RepositoryNotFoundError",
  { repo: Schema.String },
) {
  override get message() {
    return `GitHub has no repository ${this.repo}`;
  }
}

const Repository = Schema.Struct({
  full_name: Repo,
  stargazers_count: Schema.Number,
  description: Schema.NullOr(Schema.String),
});
export type Repository = typeof Repository.Type;

const get = (url: string) =>
  HttpClient.execute(
    HttpClientRequest.get(url).pipe(
      HttpClientRequest.accept("application/vnd.github+json"),
    ),
  ).pipe(Effect.timeout(TIMEOUT));

export const canonical = Effect.fn("GitHub.canonical")(function* (repo: Repo) {
  const response = yield* get(`${API}/repos/${repo}`);
  if (response.status === 404)
    return yield* new RepositoryNotFoundError({ repo });
  const { full_name } = yield* HttpClientResponse.filterStatusOk(response).pipe(
    Effect.flatMap(
      HttpClientResponse.schemaBodyJson(Schema.Struct({ full_name: Repo })),
    ),
  );
  return full_name;
});

export const search = Effect.fn("GitHub.search")(function* (name: string) {
  const { items } = yield* get(
    `${API}/search/repositories?q=${encodeURIComponent(`${name} in:name`)}&per_page=100`,
  ).pipe(
    Effect.flatMap(HttpClientResponse.filterStatusOk),
    Effect.flatMap(
      HttpClientResponse.schemaBodyJson(
        Schema.Struct({ items: Schema.Array(Repository) }),
      ),
    ),
  );
  return items;
});
