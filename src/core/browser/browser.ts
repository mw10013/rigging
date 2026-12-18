/**
 * The agent Chrome: Chrome for Testing from Playwright's browser cache, one shared profile, CDP on
 * one port. Headless for agents; windowed only while the operator signs in.
 *
 * @module
 */
import * as os from "node:os";
import * as path from "node:path";

import * as Console from "effect/Console";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as ChildProcess from "effect/process/ChildProcess";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

import { capture } from "#rigging/core/child-process.ts";

const PORT = 9333;
const START_TIMEOUT = Duration.seconds(30);
const QUIT_TIMEOUT = Duration.seconds(15);
const POLL = Duration.millis(250);
const WINDOW_POLL = Duration.seconds(1);
const ANSWER_TIMEOUT = Duration.seconds(2);

export class ChromeNotInstalledError extends Schema.TaggedError<ChromeNotInstalledError>()(
  "ChromeNotInstalledError",
  { cache: Schema.String },
) {
  override get message() {
    return `no Chrome for Testing in ${this.cache}: run vp exec playwright install chromium`;
  }
}

export class UnsupportedPlatformError extends Schema.TaggedError<UnsupportedPlatformError>()(
  "UnsupportedPlatformError",
  { platform: Schema.String },
) {
  override get message() {
    return `the agent Chrome runs on macOS and Linux, not ${this.platform}`;
  }
}

export class BrowserStartTimeoutError extends Schema.TaggedError<BrowserStartTimeoutError>()(
  "BrowserStartTimeoutError",
  { port: Schema.Number },
) {
  override get message() {
    return `the agent Chrome did not answer on port ${String(this.port)} within ${Duration.format(START_TIMEOUT)}`;
  }
}

export class ForeignBrowserError extends Schema.TaggedError<ForeignBrowserError>()(
  "ForeignBrowserError",
  { port: Schema.Number, profile: Schema.String },
) {
  override get message() {
    return `a process other than the agent Chrome (profile ${this.profile}) answers on port ${String(this.port)}; it was left alone`;
  }
}

export class BrowserQuitTimeoutError extends Schema.TaggedError<BrowserQuitTimeoutError>()(
  "BrowserQuitTimeoutError",
  { pids: Schema.Array(Schema.Number) },
) {
  override get message() {
    return `the agent Chrome (pid ${this.pids.join(", ")}) did not quit within ${Duration.format(QUIT_TIMEOUT)}`;
  }
}

/** How each platform lays out the Playwright cache, and the flags its Chrome needs. */
interface Platform {
  readonly cache: string;
  readonly binaries: readonly string[];
  readonly keyFlag: string;
  readonly userAgent: (major: string) => string;
  /** The windowed launch: on macOS through `open`, so the window comes forward with a Dock icon. */
  readonly windowed: (
    chrome: Chrome,
    flags: readonly string[],
  ) => readonly [string, ...string[]];
}

const appOf = (binary: string) =>
  binary.slice(0, binary.indexOf("/Contents/MacOS/"));

const PLATFORMS: Readonly<Record<string, (home: string) => Platform>> = {
  darwin: (home) => ({
    cache: path.join(home, "Library/Caches/ms-playwright"),
    binaries: ["chrome-mac-arm64", "chrome-mac-x64", "chrome-mac"].map(
      (folder) =>
        path.join(
          folder,
          "Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
        ),
    ),
    keyFlag: "--use-mock-keychain",
    userAgent: (major) =>
      `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`,
    windowed: (chrome, flags) => [
      "open",
      "-na",
      appOf(chrome.binary),
      "--args",
      ...flags,
    ],
  }),
  linux: (home) => ({
    cache: path.join(home, ".cache/ms-playwright"),
    binaries: ["chrome-linux64/chrome", "chrome-linux/chrome"],
    keyFlag: "--password-store=basic",
    userAgent: (major) =>
      `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`,
    windowed: (chrome, flags) => [chrome.binary, ...flags],
  }),
};

export interface Settings {
  readonly platform: Platform;
  readonly profile: string;
  readonly port: number;
}

export const settingsFor = (
  platform: string,
  home: string,
  port: number = PORT,
): Effect.Effect<Settings, UnsupportedPlatformError> => {
  const make = PLATFORMS[platform];
  return make === undefined
    ? Effect.fail(new UnsupportedPlatformError({ platform }))
    : Effect.succeed({
        platform: make(home),
        profile: path.join(home, ".local/share/agent-chrome-for-testing"),
        port,
      });
};

export const agentChrome = settingsFor(process.platform, os.homedir());

export interface Chrome {
  readonly binary: string;
  readonly major: string;
}

const BUILD = /^chromium-(?<revision>\d+)$/u;

/** The newest `chromium-<revision>` build in the cache that holds this platform's binary. */
export const findBinary = Effect.fn("Browser.findBinary")(function* (
  platform: Platform,
) {
  const fs = yield* FileSystem.FileSystem;
  const builds = (yield* fs
    .readDirectory(platform.cache)
    .pipe(Effect.orElseSucceed((): string[] => [])))
    .flatMap((name) => {
      const revision = BUILD.exec(name)?.groups?.revision;
      return revision === undefined
        ? []
        : [{ name, revision: Number(revision) }];
    })
    .toSorted((a, b) => b.revision - a.revision);
  for (const build of builds)
    for (const binary of platform.binaries) {
      const candidate = path.join(platform.cache, build.name, binary);
      if (yield* fs.exists(candidate).pipe(Effect.orElseSucceed(() => false)))
        return candidate;
    }
  return yield* new ChromeNotInstalledError({ cache: platform.cache });
});

const findChrome = Effect.fn("Browser.findChrome")(function* (
  platform: Platform,
) {
  const binary = yield* findBinary(platform);
  const { stdout } = yield* capture(ChildProcess.make(binary, ["--version"]));
  const major = /(?<major>\d+)\./u.exec(stdout)?.groups?.major;
  if (major === undefined)
    return yield* Effect.die(`${binary} --version printed ${stdout}`);
  return { binary, major } satisfies Chrome;
});

const commonFlags = (settings: Settings) => [
  `--user-data-dir=${settings.profile}`,
  `--remote-debugging-port=${String(settings.port)}`,
  "--no-first-run",
  "--no-default-browser-check",
];

export const headlessCommand = (
  settings: Settings,
  chrome: Chrome,
): readonly [string, ...string[]] => [
  chrome.binary,
  ...commonFlags(settings),
  "--disable-background-timer-throttling",
  "--disable-renderer-backgrounding",
  "--disable-backgrounding-occluded-windows",
  settings.platform.keyFlag,
  "--headless=new",
  "--window-size=1440,900",
  `--user-agent=${settings.platform.userAgent(chrome.major)}`,
];

export const loginCommand = (
  settings: Settings,
  chrome: Chrome,
  url: Option.Option<string>,
) =>
  settings.platform.windowed(chrome, [
    ...commonFlags(settings),
    settings.platform.keyFlag,
    ...Option.toArray(url),
  ]);

const CdpVersion = Schema.Struct({
  Browser: Schema.String,
  webSocketDebuggerUrl: Schema.String,
});

const CdpTargets = Schema.Array(Schema.Struct({ type: Schema.String }));

const getJson = <S extends Schema.Top>(
  settings: Settings,
  route: string,
  schema: S,
) =>
  Effect.tryPromise(async () => {
    const response = await fetch(
      `http://127.0.0.1:${String(settings.port)}/json/${route}`,
      {
        signal: AbortSignal.timeout(Duration.toMillis(ANSWER_TIMEOUT)),
      },
    );
    return (await response.json()) as unknown;
  }).pipe(Effect.flatMap(Schema.decodeUnknownEffect(schema)), Effect.option);

const version = (settings: Settings) =>
  getJson(settings, "version", CdpVersion);

const pageCount = (settings: Settings) =>
  getJson(settings, "list", CdpTargets).pipe(
    Effect.map(
      Option.map(
        (targets) => targets.filter((target) => target.type === "page").length,
      ),
    ),
  );

export interface Status {
  readonly rigging: 1;
  readonly answering: boolean;
  readonly port: number;
  readonly browser?: string;
  readonly mode?: "headless" | "windowed";
}

interface AgentProcess {
  readonly pid: number;
  readonly command: string;
}

/**
 * The agent Chrome's main process in `ps -Ao pid=,command=` output: it carries the port and the
 * profile, and its helpers carry `--type=`.
 */
export const agentProcesses = (
  settings: Settings,
  ps: string,
): AgentProcess[] => {
  const flags = commonFlags(settings).slice(0, 2);
  return ps.split("\n").flatMap((line) => {
    const { pid, command } =
      /^\s*(?<pid>\d+)\s(?<command>.*)$/u.exec(line)?.groups ?? {};
    return pid !== undefined &&
      command !== undefined &&
      !command.includes(" --type=") &&
      flags.every((flag) => command.includes(flag))
      ? [{ pid: Number(pid), command }]
      : [];
  });
};

const running = Effect.fn("Browser.running")(function* (settings: Settings) {
  const { stdout } = yield* capture(
    ChildProcess.make("ps", ["-Ao", "pid=,command="]),
  );
  return agentProcesses(settings, stdout);
});

/** The mode comes from the agent Chrome's command line, so a foreign browser on the port has none. */
export const status = Effect.fn("Browser.status")(function* (
  settings: Settings,
) {
  const found = yield* version(settings);
  if (Option.isNone(found))
    return {
      rigging: 1,
      answering: false,
      port: settings.port,
    } satisfies Status;
  const [agent] = yield* running(settings);
  return {
    rigging: 1,
    answering: true,
    port: settings.port,
    browser: found.value.Browser,
    ...(agent === undefined
      ? {}
      : {
          mode: agent.command.includes(" --headless") ? "headless" : "windowed",
        }),
  } satisfies Status;
});

const waitFor = <E, E2, R>(
  check: Effect.Effect<boolean, E2, R>,
  timeout: Duration.Duration,
  onTimeout: () => E,
) =>
  check.pipe(
    Effect.repeat({ schedule: Schedule.spaced(POLL), until: (done) => done }),
    Effect.timeoutOrElse({
      duration: timeout,
      orElse: () => Effect.fail(onTimeout()),
    }),
    Effect.asVoid,
  );

const answering = (settings: Settings) =>
  version(settings).pipe(Effect.map(Option.isSome));

const spawnDetached = Effect.fn("Browser.spawnDetached")(function* ([
  program,
  ...args
]: readonly [string, ...string[]]) {
  const child = yield* ChildProcess.make(program, args, {
    detached: true,
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
  });
  // The spawner kills a referenced child when the scope closes.
  yield* child.unref;
}, Effect.scoped);

export const start = Effect.fn("Browser.start")(function* (settings: Settings) {
  const now = yield* status(settings);
  if (now.answering) {
    yield* Console.error(
      `ok    the agent Chrome already answers on port ${String(settings.port)}`,
    );
    return now;
  }
  const chrome = yield* findChrome(settings.platform);
  yield* spawnDetached(headlessCommand(settings, chrome));
  yield* waitFor(
    answering(settings),
    START_TIMEOUT,
    () => new BrowserStartTimeoutError({ port: settings.port }),
  );
  yield* Console.error(
    `ok    started the agent Chrome headless on port ${String(settings.port)}`,
  );
  return yield* status(settings);
});

/** Closes the browser over CDP, which writes out its cookies, then waits for its process to exit. */
const quit = Effect.fn("Browser.quit")(function* (settings: Settings) {
  const pids = (yield* running(settings)).map(({ pid }) => pid);
  const found = yield* version(settings);
  if (Option.isSome(found) && pids.length === 0)
    return yield* new ForeignBrowserError({
      port: settings.port,
      profile: settings.profile,
    });
  if (Option.isSome(found))
    yield* Effect.tryPromise(
      () =>
        new Promise<void>((resolve, reject) => {
          const socket = new WebSocket(found.value.webSocketDebuggerUrl);
          socket.addEventListener("open", () => {
            socket.send(JSON.stringify({ id: 1, method: "Browser.close" }));
          });
          socket.addEventListener("close", () => {
            resolve();
          });
          socket.addEventListener("error", () => {
            reject(new Error("CDP socket error"));
          });
        }),
    ).pipe(Effect.ignore);
  else
    for (const pid of pids)
      yield* Effect.try(() => process.kill(pid, "SIGTERM")).pipe(Effect.ignore);
  yield* waitFor(
    running(settings).pipe(Effect.map((left) => left.length === 0)),
    QUIT_TIMEOUT,
    () => new BrowserQuitTimeoutError({ pids }),
  );
});

/** Done once the operator quits the browser or closes its last window. */
const windowClosed = (settings: Settings) =>
  pageCount(settings).pipe(
    Effect.map(
      Option.match({ onNone: () => true, onSome: (pages) => pages === 0 }),
    ),
  );

export const login = Effect.fn("Browser.login")(function* (
  settings: Settings,
  url: Option.Option<string>,
) {
  const chrome = yield* findChrome(settings.platform);
  yield* quit(settings);
  yield* spawnDetached(loginCommand(settings, chrome, url));
  yield* waitFor(
    pageCount(settings).pipe(Effect.map(Option.exists((pages) => pages > 0))),
    START_TIMEOUT,
    () => new BrowserStartTimeoutError({ port: settings.port }),
  );
  yield* Console.error(
    "sign in in the Chrome for Testing window, then close the window; the agent Chrome then starts headless again",
  );
  yield* windowClosed(settings).pipe(
    Effect.repeat({
      schedule: Schedule.spaced(WINDOW_POLL),
      until: (done) => done,
    }),
  );
  yield* quit(settings);
  return yield* start(settings);
});
