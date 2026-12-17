# The packed package in an app

An app installs `@mw10013/rigging` and uses its library exports: the Vitest presets (`core/test`, `core/browser-test`), the Playwright base config (`e2eConfig`), the `serverEndpoint()` Vite plugin, the lint rules and conventions plugin, and the `rigging` bin from its scripts. `fixtures/local` is that app, and `vp run smoke` installs the packed tarball into a copy of it and runs its suites.

## Sub-features

- `pkg-pack` builds `dist/` and packs a tarball whose manifest lists exactly the source's exports and bins.
- `pkg-dlx` runs the bin from the tarball with `vp dlx` in an empty repository, with only required peers.
- `pkg-unit` runs the `unit` project from `unitProject()` and writes `.test-results/test/<time>/results.json`.
- `pkg-browser` runs the `browser` project from `browserProject()` in headless Chromium.
- `pkg-e2e` starts the `e2e` server through `rigging server` with `serverEndpoint()` publishing Vite's port, and runs Playwright from `e2eConfig()`.
- `pkg-lint` spreads `lint` from `core/lint/rules` into an app's `vite.config.ts` (not covered by smoke).

## How to get to it (user POV)

- An app's `devDependencies` holds `"@mw10013/rigging": "<x.y.z>"`; its scripts run `vp run test`, `vp run test:e2e`, `vp check`.
- From this checkout: `vp run smoke`, or the tarball with `vp dlx -s --package file:<tgz> rigging ...`.

## Driving it with the rigging CLI

Preconditions:

- Doctor passes on the current run.
- Network for `vp install` in the copy and for Playwright's Chromium download on a cold machine.

- **Build and check the manifest.** `step package/01-build-test --in {checkout} -- vp test run scripts/build.test.ts`. Exit 0. It builds the package and checks the exports, bins and layer boundaries.
- **Smoke.** `step package/02-smoke --in {checkout} -- vp run smoke`. Exit 0, and the last line is `smoke: mw10013-rigging-<version>.tgz passed in an empty repository and in an app`. The output shows `worktree list --json` in an empty repository, the unit and browser runs, and the e2e run against the `e2e` server.
- **Failure keeps the copy.** On a failure the last line is `smoke: failed; <dir> keeps the app and its results`. Copy `<dir>/local/.test-results/` and `<dir>/local/.rigging/servers/e2e/runs/` into `{evidence}` with `cp -R` steps, then stop its server with `step package/03-stop --in <dir>/local -- rigging server stop e2e` before you delete `<dir>`.
- **Tarball by hand.** To drive another feature from the tarball, begin the run with `doctor.ts --new --tarball`. Every step's `rigging` then runs `vp dlx -s --package file:<tgz> rigging`, and `build.txt` names the tarball.

## Gotchas

- smoke works in a temp folder from `fs.makeTempDirectory`, not `$RUN/scratch`, and deletes it on success. Its saved output is the evidence.
- smoke strips the checkout's `node_modules/.bin` from `PATH` so the app runs only the tarball's `rigging`. A hand-run copy without that runs the source-linked bin and proves nothing about the tarball.
- `npm pack dist` with a relative name packs the npm registry package `dist`. Pass the absolute path of the checkout's `dist`, as Doctor does.
- `pkg-lint` has no drive yet. `vp check` in the checkout runs rigging's own config, which imports the rules from source, not from the tarball.
