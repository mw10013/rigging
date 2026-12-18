/**
 * `rigging browser start|login|status`. Each prints one JSON {@link Status} on stdout and human lines
 * on stderr. `status` exits 3 when the agent Chrome does not answer.
 *
 * @module
 */
import * as Argument from "effect/cli/Argument";
import * as Command from "effect/cli/Command";
import * as Effect from "effect/Effect";

import { printJson, reported } from "#rigging/core/server/command.ts";

import * as Browser from "./browser.ts";

const start = Command.make(
  "start",
  {},
  Effect.fn("Command.start")(function* () {
    yield* printJson(yield* Browser.start(yield* Browser.agentChrome));
  }, reported),
).pipe(
  Command.withShortDescription(
    "Adopt the agent Chrome when it answers on 9333, else launch it headless and wait until it does",
  ),
);

const login = Command.make(
  "login",
  {
    url: Argument.String("url").pipe(
      Argument.optional,
      Argument.withDescription(
        "The page to open, e.g. https://accounts.google.com",
      ),
    ),
  },
  Effect.fn("Command.login")(function* ({ url }) {
    yield* printJson(yield* Browser.login(yield* Browser.agentChrome, url));
  }, reported),
).pipe(
  Command.withShortDescription(
    "Reopen the agent Chrome with a window for the operator to sign in; once the window closes, start it headless again",
  ),
);

const status = Command.make(
  "status",
  {},
  Effect.fn("Command.status")(function* () {
    const now = yield* Browser.status(yield* Browser.agentChrome);
    yield* printJson(now);
    if (!now.answering) process.exitCode = 3;
  }, reported),
).pipe(
  Command.withShortDescription(
    "Print whether the agent Chrome answers, its version and its mode; exits 3 unless it answers",
  ),
);

export const command = Command.make("browser").pipe(
  Command.withDescription(
    "The shared agent Chrome: Chrome for Testing from Playwright's cache, profile ~/.local/share/agent-chrome-for-testing, CDP on http://127.0.0.1:9333.",
  ),
  Command.withSubcommands([start, login, status]),
);
