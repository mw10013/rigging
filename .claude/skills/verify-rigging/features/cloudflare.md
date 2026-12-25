# Cloudflare stages and logs

The `cloudflare` layer's commands run an app's stages. `rigging local` runs this checkout's `dev` and `e2e` stages as `rigging server` servers and destroys them. `rigging stage` writes the GitHub Actions deploy workflow and brings up, checks, waits on, resets and destroys `staging` and `production`. `rigging logs` shows, follows and waits on a deployed stage's Worker logs. Most of it needs Cloudflare and GitHub accounts; this file names what is reachable without them.

## Sub-features

- `local-start` starts the environment's server with `ALCHEMY_STAGE=<env>-$USER` and `SANDBOX_ENVIRONMENT=<env>` in its environment, and `stage=<env>-$USER` on the start line. Reachable.
- `local-destroy` stops the server and runs `alchemy destroy --stage <env>-$USER --yes`. Needs an Alchemy app.
- `stage-workflow` writes `.github/workflows/rigging-deploy.yml` from `package.json`'s `rigging.deployPathsIgnore`. Reachable.
- `stage-up`, `stage-check`, `stage-wait`, `stage-reset`, `stage-destroy` deploy and inspect a stage. Need credentials and a repository.
- `logs-show`, `logs-follow`, `logs-wait` read a deployed stage's Worker logs. Need a deployed stage.

## How to get to it (user POV)

- An app's scripts: `vp run dev` (`rigging local start dev -- vp run dev:alchemy`), `vp run db:reset`, `vp run stage up staging`.
- `vp exec rigging local|stage|logs ...` in an app with the optional Alchemy peers.
- From this checkout: `step ... --in app -- rigging local|stage|logs ...`.

## Driving it with the rigging CLI

Preconditions:

- Doctor passes on the current run. The scratch app from `fixtures/app` exists: `step cloudflare/00-app -- cp -R {fixtures}/app {scratch}/app`, as in [server.md](./server.md).
- `$USER` is lowercase letters and digits.

- **Local start.** `step cloudflare/01-local-start --in app -- rigging local start dev -- node serve.ts`. Exit 0, `state: "running"`. Second views: `step cloudflare/02-curl -- curl -s http://127.0.0.1:<port>/` prints `verify-app stage=dev-<user>`, and `step cloudflare/03-log --in app -- rigging server logs dev -n 2` shows `stage=dev-<user>` on the start line. Stop it with `step cloudflare/04-stop --in app -- rigging server stop dev`. Cleanup keeps the run log.
- **Workflow.** `step cloudflare/05-workflow --in app -- rigging stage workflow`. Exit 0, stdout `wrote .github/workflows/rigging-deploy.yml; commit it and push it to main, then production`. Second view: `step cloudflare/06-file --in app -- cat .github/workflows/rigging-deploy.yml`. To prove `deployPathsIgnore`, add `"rigging": {"deployPathsIgnore": ["notes/**"]}` to `app/package.json` with your editor, rerun the step as `07-workflow`, and the file's `paths-ignore` lists `notes/**`.
- **Unreachable, by prerequisite.** Record the command and its failure; do not stand in another path.
  - `local destroy dev`: an Alchemy app (`alchemy.run.ts`, `alchemy` installed). In a plain app it stops the server, then fails `DestroyError` (`Stack entrypoint 'alchemy.run.ts' does not exist`).
  - `stage up|check <stage>`: `stacks/stage-env.ts` in the app, `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` with Account API Tokens Edit, a GitHub token with `repo`, `@alchemy.run/github`, and an `origin` on GitHub holding the workflow on `main` and the stage's branch. Without the module, `check` and `up --dry-run` exit 1 with `cannot load <app>/stacks/stage-env.ts`.
  - `stage wait|reset|destroy <stage>`: the above, plus a deployed stage. `destroy` and `reset` delete a stage's data; never run them on a stage this run did not create.
  - `logs show|follow <stage>`, and `logs wait <time> --out <file>` beside a running `follow`: a deployed stage and an authenticated `cf` CLI (`cf auth login`). `logs show` queries Cloudflare observability for `<app>-website-<stage>` and `<app>-backend-<stage>`.

## Gotchas

- `local start` accepts any command, so the reachable drive proves the stage environment, not `alchemy dev`. The Alchemy apply path is what `verify-server-start` models.
- `logs show` uses the machine's `cf` login even with `CLOUDFLARE_API_TOKEN` unset. Its query is read-only, but it reaches the network and the user's account.
- `local destroy` finds `alchemy` on the `PATH` that `vpx` builds, which includes the checkout's `node_modules/.bin`. The Alchemy that runs is rigging's dev pin, not the app's.
- `stage up production` writes only with `--confirm production`. Never drive production.
