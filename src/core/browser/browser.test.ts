import * as fs from "node:fs";
import { createServer, type Server } from "node:http";
import * as os from "node:os";
import * as path from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterEach, beforeEach, describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as Browser from "./browser.ts";

let home: string;

beforeEach(() => {
  home = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "rigging-browser-")),
  );
});

afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true });
});

const MAC_BINARY =
  "chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing";

const install = (cache: string, build: string, binary: string) => {
  const file = path.join(home, cache, build, binary);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "");
  return file;
};

const listen = (handler: Parameters<typeof createServer>[1]) =>
  new Promise<Server>((resolve) => {
    const server = createServer(handler);
    server.listen(0, "127.0.0.1", () => {
      resolve(server);
    });
  });

const portOf = (server: Server) => {
  const address = server.address();
  if (address === null || typeof address === "string")
    throw new Error("no port");
  return address.port;
};

const close = (server: Server) =>
  new Promise<void>((resolve) => {
    server.close(() => {
      resolve();
    });
  });

const freePort = async () => {
  const server = await listen((_request, response) => response.end());
  const port = portOf(server);
  await close(server);
  return port;
};

/** Answers every request as CDP's `/json/version` does; no process of the agent profile runs. */
const fakeCdp = Effect.acquireRelease(
  Effect.promise(() =>
    listen((_request, response) => {
      response.setHeader("content-type", "application/json");
      response.end(
        JSON.stringify({
          Browser: "Chrome/159.0.8154.6",
          webSocketDebuggerUrl: "ws://127.0.0.1/devtools/browser/x",
        }),
      );
    }),
  ),
  (server) => Effect.promise(() => close(server)),
);

describe("findBinary", () => {
  it.effect("picks the newest chromium build that holds the binary", () =>
    Effect.gen(function* () {
      const cache = "Library/Caches/ms-playwright";
      install(cache, "chromium-99", MAC_BINARY);
      const newest = install(cache, "chromium-1200", MAC_BINARY);
      install(cache, "chromium_headless_shell-1300", MAC_BINARY);
      fs.mkdirSync(path.join(home, cache, "chromium-1300"));
      const settings = yield* Browser.settingsFor("darwin", home);
      expect(yield* Browser.findBinary(settings.platform)).toBe(newest);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("reads Linux's cache and layout", () =>
    Effect.gen(function* () {
      const binary = install(
        ".cache/ms-playwright",
        "chromium-1255",
        "chrome-linux64/chrome",
      );
      const settings = yield* Browser.settingsFor("linux", home);
      expect(yield* Browser.findBinary(settings.platform)).toBe(binary);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("names the install command when the cache has no Chrome", () =>
    Effect.gen(function* () {
      const settings = yield* Browser.settingsFor("darwin", home);
      const error = yield* Effect.flip(Browser.findBinary(settings.platform));
      expect(error._tag).toBe("ChromeNotInstalledError");
      expect(error.message).toContain("vp exec playwright install chromium");
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("settingsFor", () => {
  it.effect("refuses a platform other than macOS and Linux", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(Browser.settingsFor("win32", home));
      expect(error.message).toContain("win32");
    }),
  );
});

describe("commands", () => {
  const chrome = { binary: `/cache/chromium-1/${MAC_BINARY}`, major: "159" };

  it.effect("launches headless with agent-chrome.md's flags", () =>
    Effect.gen(function* () {
      const settings = yield* Browser.settingsFor("darwin", "/home");
      expect(Browser.headlessCommand(settings, chrome)).toStrictEqual([
        chrome.binary,
        "--user-data-dir=/home/.local/share/agent-chrome-for-testing",
        "--remote-debugging-port=9333",
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-background-timer-throttling",
        "--disable-renderer-backgrounding",
        "--disable-backgrounding-occluded-windows",
        "--use-mock-keychain",
        "--headless=new",
        "--window-size=1440,900",
        "--user-agent=Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36",
      ]);
    }),
  );

  it.effect("opens the login window through open on macOS", () =>
    Effect.gen(function* () {
      const settings = yield* Browser.settingsFor("darwin", "/home");
      expect(
        Browser.loginCommand(
          settings,
          chrome,
          Option.some("https://accounts.google.com"),
        ),
      ).toStrictEqual([
        "open",
        "-na",
        "/cache/chromium-1/chrome-mac-arm64/Google Chrome for Testing.app",
        "--args",
        "--user-data-dir=/home/.local/share/agent-chrome-for-testing",
        "--remote-debugging-port=9333",
        "--no-first-run",
        "--no-default-browser-check",
        "--use-mock-keychain",
        "https://accounts.google.com",
      ]);
    }),
  );

  it.effect("runs the binary for the login window on Linux", () =>
    Effect.gen(function* () {
      const settings = yield* Browser.settingsFor("linux", "/home");
      const linux = { binary: "/cache/chrome", major: "159" };
      expect(
        Browser.loginCommand(settings, linux, Option.none()),
      ).toStrictEqual([
        "/cache/chrome",
        "--user-data-dir=/home/.local/share/agent-chrome-for-testing",
        "--remote-debugging-port=9333",
        "--no-first-run",
        "--no-default-browser-check",
        "--password-store=basic",
      ]);
    }),
  );
});

describe("agentProcesses", () => {
  it.effect("finds only the main process with the agent profile and port", () =>
    Effect.gen(function* () {
      const settings = yield* Browser.settingsFor("darwin", "/home");
      const flags =
        "--user-data-dir=/home/.local/share/agent-chrome-for-testing --remote-debugging-port=9333";
      const ps = [
        ` 101 /chrome ${flags} --headless=new`,
        ` 102 /helper --type=renderer ${flags}`,
        ` 103 /chrome --user-data-dir=/other --remote-debugging-port=9333`,
        ` 104 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome`,
      ].join("\n");
      expect(Browser.agentProcesses(settings, ps)).toStrictEqual([
        { pid: 101, command: `/chrome ${flags} --headless=new` },
      ]);
    }),
  );
});

describe("start", () => {
  it.effect(
    "adopts a browser that already answers, without looking for Chrome",
    () =>
      Effect.gen(function* () {
        const server = yield* fakeCdp;
        const settings = yield* Browser.settingsFor(
          "darwin",
          home,
          portOf(server),
        );
        const status = yield* Browser.start(settings);
        expect(status).toMatchObject({
          answering: true,
          port: portOf(server),
          browser: "Chrome/159.0.8154.6",
        });
        expect(status).not.toHaveProperty("mode");
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "fails naming the install command when nothing answers and Chrome is absent",
    () =>
      Effect.gen(function* () {
        const port = yield* Effect.promise(freePort);
        const settings = yield* Browser.settingsFor("darwin", home, port);
        expect(yield* Browser.status(settings)).toStrictEqual({
          rigging: 1,
          answering: false,
          port,
        });
        const error = yield* Effect.flip(Browser.start(settings));
        expect(error._tag).toBe("ChromeNotInstalledError");
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("login", () => {
  it.effect(
    "leaves alone a browser on the port that is not the agent Chrome",
    () =>
      Effect.gen(function* () {
        const binary = install(
          ".cache/ms-playwright",
          "chromium-1",
          "chrome-linux64/chrome",
        );
        fs.writeFileSync(binary, "#!/bin/sh\necho 'Chromium 159.0.8154.6'\n");
        fs.chmodSync(binary, 0o755);
        const server = yield* fakeCdp;
        const settings = yield* Browser.settingsFor(
          "linux",
          home,
          portOf(server),
        );
        const error = yield* Effect.flip(
          Browser.login(settings, Option.none()),
        );
        expect(error._tag).toBe("ForeignBrowserError");
        expect(yield* Browser.status(settings)).toMatchObject({
          answering: true,
        });
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
