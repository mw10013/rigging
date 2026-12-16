/**
 * A deployed stage's values travel as one dotenv: `stage up` hands it to the CI stack, which
 * stores it as the stage's repository secret, and `stage deploy` reads it back in GitHub Actions.
 * Both ends read it with Node's `util.parseEnv`.
 *
 * @module
 */
import { parseEnv } from "node:util";

import * as Array from "effect/Array";
import * as Function from "effect/Function";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import * as Result from "effect/Result";

export const parseDotenv = (
  text: string,
): Record.ReadonlyRecord<string, string> =>
  Record.filterMap(
    parseEnv(text),
    Result.liftPredicate(Predicate.isNotUndefined, Function.constVoid),
  );

const NAME = /^[A-Za-z_]\w*$/u;

/**
 * `parseEnv` honours no escapes: a quoted value ends at the first matching quote, and inside
 * double quotes `\n` becomes a newline. A bare value is trimmed and ends at `#`.
 */
const lineOf = (name: string, value: string): Option.Option<string> => {
  if (!NAME.test(name) || value.includes("\r")) return Option.none();
  const quote = Array.findFirst(
    ["'", "`", '"'],
    (candidate) =>
      !value.includes(candidate) &&
      (candidate !== '"' || !value.includes(String.raw`\n`)),
  );
  if (Option.isSome(quote))
    return Option.some(`${name}=${quote.value}${value}${quote.value}`);
  const bare =
    value === value.trim() && !/[\n#]/u.test(value) && !/^["'`]/u.test(value);
  return bare ? Option.some(`${name}=${value}`) : Option.none();
};

/** The dotenv `parseEnv` reads back as `values`, or the names whose value or name no dotenv can hold. */
export const serializeDotenv = (
  values: Record.ReadonlyRecord<string, string>,
): Result.Result<string, readonly string[]> => {
  const [lines, unwritable] = Array.separate(
    Record.toEntries(values).map(([name, value]) =>
      Result.fromOption(lineOf(name, value), () => name),
    ),
  );
  return unwritable.length > 0
    ? Result.fail(unwritable)
    : Result.succeed(lines.map((line) => `${line}\n`).join(""));
};
