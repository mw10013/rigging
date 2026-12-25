---
name: verify-server-start
description: Model-check what `rigging server start` tells its caller (running, ServerDegradedError, ServerExitedError, PortTakenError) against every interleaving of the runner, alchemy dev, its sidecar, the log pipe and a stranger on the port. Use when a change touches src/core/server/server.ts (start, run, openRunLog, sight, waitAnswering, stopRecorded), src/core/server/domain.ts (stateOf, listenerOf, applyOf) or src/core/server/port.ts, or when a start misreports a server's state.
---

# Verify `rigging server start`

## The promise

**Rule.** When `rigging server start` reports running, degraded, exited or port taken, that was true of the server at some moment while start ran.

**Harm when it breaks.** The caller acts on a false report. An e2e run tests a stack that is still applying or has failed. An agent chases a port conflict that does not exist, or restarts a server that is fine.

The model is `verification/server-start/ServerStart.tla`. Each rule is an invariant there:

| Invariant                | start said                                   | it must be true that                                                              |
| ------------------------ | -------------------------------------------- | --------------------------------------------------------------------------------- |
| `RunningMeansApplied`    | `state: "running"`                           | the server answered on its port while alchemy's latest apply had ended in `Done:` |
| `DegradedMeansFailed`    | `ServerDegradedError`                        | this run's alchemy really logged a failure (not an earlier run's)                 |
| `ExitedMeansDied`        | `ServerExitedError`                          | the command or its runner really died                                             |
| `PortTakenMeansStranger` | `PortTakenError`                             | a process outside the server held the port when start ran `lsof`                  |
| `RunnerEndsTheRun`       | (the runner removed the run's files)         | none of the run's processes still holds the port, the sidecar included (#30)      |
| `KilledMeansCrashed`     | `state: "killed"` (a sight start decides on) | the runner died before it finished its run, so it wrote no exit line (#63)        |

## Run it

```sh
vp run verify:server-start
```

It takes about 3 seconds. `verification/server-start/check.ts`, an Effect program, runs TLC through `verification/tlc.ts`, with the Java and TLC that the root `mise.toml` pins. The first run installs them and needs the network. TLC's full output for each run goes to `$OUT`, a temp folder by default. The check does three things:

1. **Conformance.** `conformance.ts` writes `CodeTables.tla` from the real `stateOf`, `listenerOf` and `applyOf` in `src/core/server/domain.ts`, run on every input the model can give them. That covers 128 sightings, 8 listener cases, and 121 sequences of alchemy log lines in one run's file. TLC then checks the model's `StateOf`, `ListenerOf` and `ApplyAfter` against those answers. A mismatch prints the rows that differ.
2. **Rules.** `main.cfg` checks `RunningMeansApplied`, `DegradedMeansFailed`, `ExitedMeansDied`, `PortTakenMeansStranger`, `RunnerEndsTheRun`, `KilledMeansCrashed` and `TypeOK`. That is about 58,000 distinct states.
3. **Staleness.** It diffs `server.ts`, `domain.ts` and `port.ts` against the sync commit below.

Exit 0 means every step came out as recorded here and the covered code has not changed since the sync commit. Exit 1 means a check failed, and the output says which one. Exit 2 means every check passed, but the covered code has changed since the sync commit. Conformance cannot see most of that code, so a 2 is not a pass. Do the review in "Does my change touch it?".

To try a model change without touching the repo copy, copy the `.tla` and `.cfg` files to a scratch folder, edit them there, and run `MODEL_DIR=<folder> vp run verify:server-start`. Conformance still runs against this checkout's code.

## Does my change touch it?

Coverage, and how each piece is kept in step with the code:

| Code                                                                                                                                                     | Model                                                                                                                                                                  | Kept in step by                                          |
| -------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| `domain.ts` `stateOf`                                                                                                                                    | `StateOf`                                                                                                                                                              | conformance (automatic)                                  |
| `domain.ts` `listenerOf`, `descends`; `server.ts` `portListener`, `markedPids` (`RIGGING_RUN=<run>` in a listener's environment)                         | `ListenerOf`, `SightAsksWhoListens` (lsof, ps and ps -E as one step)                                                                                                   | conformance for `listenerOf`; reading for `portListener` |
| `domain.ts` `applyOf`, `APPLY_EVENTS`                                                                                                                    | `ApplyAfter`                                                                                                                                                           | conformance (automatic)                                  |
| `server.ts` `run`'s pump (`Stream.merge` of each stream's `lines`, `openRunLog`'s `write`), forked in the runner's scope                                 | `LogWritesLine`, which needs `RunnerUp`: a line still in the pipe when the runner crashes is never written                                                             | reading                                                  |
| `server.ts` `start`: the stale-record branch, the runner spawn, `waitUntil(recorded, RECORD_TIMEOUT)`                                                    | `StartClearsStale`, `StartLaunchesRunner`, `StartSeesRecord`, `StartRecordTimesOut`                                                                                    | reading                                                  |
| `server.ts` `sight`: the order of its reads (record, endpoint, `portListener`, `runLog(record)`, `runnerAlive`, `groupAlive`, record again, `answering`) | `SightReadsRecord` … `SightRereadsRecord`, `SightFetches`, one action per read, in that order                                                                          | reading                                                  |
| `server.ts` `waitAnswering`: the order of its checks (running, failure, `Taken`, not starting, deadline)                                                 | `Verdict`, `StartDecides`, `StartPollsAgain`, `StartTimesOut`                                                                                                          | reading                                                  |
| `server.ts` `run`: spawn, record write, `finish` (`endMarked` ends the run's processes outside its group, the pump drains, exit marker, `removeFiles`)   | `RunnerSpawnsCommand`, `RunnerWritesRecord`, `RunnerRemovesFiles`, `RunnerExits`, `RunnerCrashes`                                                                      | reading                                                  |
| `port.ts` `publishFreePort`                                                                                                                              | `CommandPublishesPort`, `StrangerTakesPort`                                                                                                                            | reading                                                  |
| alchemy dev's apply lines and sidecar (`node_modules/alchemy/src/Local/RpcSpawner.ts`, `Cli/commands/dev.ts`)                                            | `AlchemyBegins`, `AlchemyFailsEarly`, `SidecarBinds`, `AlchemyApplies`, `AlchemyFails`, `AlchemyReloads`, `CommandExits`, `CommandCrashes`, `SidecarNoticesParentGone` | reading, on an alchemy upgrade                           |

**Sync commit: `4ebf4da602db5a3132a71fc0dea2d227d9b51f08`.** At that commit the model was confirmed to describe the code above. To see what changed since then:

```sh
git diff 4ebf4da602db5a3132a71fc0dea2d227d9b51f08 -- src/core/server/server.ts src/core/server/domain.ts src/core/server/port.ts
```

`check.ts` runs that diff as its last step, and it exits 2 when the diff is not empty. Conformance catches changes to the three pure functions. For every other row marked "reading", open the changed code and the model action beside it. Check that the action still does what the code does, in the same order, with the same split into steps. A change to `sight` that conformance missed was caught this way: answering without `listener._tag === "Server"` needs `snap.lis = "server"` dropped from `SightFetches`, and then `RunningMeansApplied` breaks, because a stranger binds the port between `lsof` and the fetch. In particular:

- `sight` reads one thing per step, and `waitAnswering` decides from those reads. A new read, a reordered read, or a check that moves within `waitAnswering` changes the model.
- An `await`, a spawned process, or a file write between two lines of code is a point where other processes move. Two code steps with one of these between them must stay two model steps.

Move the sync commit forward, here and only here, only after you have confirmed that the model describes the code at the new commit and `vp run verify:server-start` exits 0.

## Read a result

Read every TLC result with the pstack `/statechart` skill. Run it on a scratch copy of `ServerStart.tla` with `main.cfg`. For a broken rule it gives the shortest path that breaks it. When every rule holds, it draws how a start moves between states. `check.ts` prints only the action names of a path. The full trace is in `$OUT/main.out`.

To tell a real bug from a modeling error, replay the path against the real code, one step per action. The replay of the fixed finding, below, shows the pattern: a scratch checkout (`git init`, a `package.json` of `{"name":"app"}`), a small Node script that plays alchemy's part, and `vpx <repo>/src/bin/rigging.ts server start dev -- <command>`. If the real code does not do what the path says, the model is wrong. Fix the model, not the rule. If the real code does misreport, it is a finding. Report it with the path in the code's words. Do not weaken the rule or the model to make it pass, and do not change product code unless the user asks.

## When a change is meant to change behavior

1. Change the model action or operator that mirrors the code, in a scratch copy, and run it with `MODEL_DIR`.
2. If a rule breaks, read the path with `/statechart` and replay it. A new rule that the change promises goes into the model as an invariant and into `main.cfg`.
3. Show the new or changed rule failing on a broken variant, such as a removed check or a reordered step, before you trust it passing.
4. Copy the model back, run `vp run verify:server-start`, update the coverage table, and move the sync commit.

These broken variants were each confirmed to fail at the sync commit. Use them to check that the check still has teeth:

| Broken variant                                                                                                                                                | Fails                          |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------ |
| `stateOf` drops `&& seen.apply._tag !== "Applying"`                                                                                                           | conformance (`StateOf` rows)   |
| …and the model's `StateOf` follows it (`ELSE IF ans THEN "running"`)                                                                                          | `RunningMeansApplied`          |
| The model's `SightReadsLog` reads the stale run's failure when this run has logged nothing (as if `sight` read the newest `runs/*.log`, not `runLog(record)`) | `DegradedMeansFailed`          |
| `waitAnswering` exits on `now.state !== "running"` instead of `!== "starting"` (model: `Verdict`)                                                             | `ExitedMeansDied`              |
| `BindWaitsForBanner = FALSE` in `main.cfg` (assumption A1 dropped)                                                                                            | `RunningMeansApplied`          |
| `RunnerRemovesFiles` leaves `sidecar` unchanged (as if `finish` dropped `endMarked`)                                                                          | `RunnerEndsTheRun`             |
| `stateOf` reads a dead runner and group as `"killed"` whether or not the record is still there (drops `seen.recordOutlivedRunner`)                            | conformance (`StateOf` rows)   |
| …and the model's `SightRereadsRecord` sets `kept` from the first read alone (`!.kept = snap.rec`), as if `sight` read the record once                         | `KilledMeansCrashed`           |
| `listenerOf` drops `!marked.has(pid) &&`                                                                                                                      | conformance (`ListenerOf` row) |
| …and the model's `ListenerOf` follows it (`ELSE IF foreignListens \/ ~cmdAlive THEN "taken"`)                                                                 | `PortTakenMeansStranger`       |

## Fixed finding: a crashed alchemy's own sidecar read as a stranger (#29)

`PortTakenMeansStranger` broke before #29. When alchemy's supervisor died during an apply, launchd adopted its sidecar, `listenerOf` found a listener that did not descend from `record.group` and returned `Taken`, and start stopped the server with `PortTakenError` naming the server's own sidecar. Now `portListener` reads the listening pids' environments, and `listenerOf` counts a listener carrying `RIGGING_RUN=<run>` as the server's. start ends in `ServerExitedError` once the run ends. The `listenerOf` test "counts a listener adopted by launchd as the server when it carries the run's marker" in `src/core/server/server.test.ts` covers it; no test replays the crash through the real CLI.

## Fixed finding: a clean exit read as killed (#63)

`KilledMeansCrashed` broke on the first model of `killed`. `sight` read the record, the run then ended cleanly (the runner removed its record and exited), and `sight` saw the runner and group dead, so it reported a stopped run as killed. Now `sight` reads the record again after `groupAlive`, and `stateOf` reads a dead run as `killed` only when the record still names it (`recordOutlivedRunner`); otherwise the run stopped.

## Scope

**Bounds** (`main.cfg`): one new run, plus an optional stale record from a dead earlier run whose apply failed. At most one reload, one stranger, and one runner crash.

**Assumptions**:

- **A1** (`BindWaitsForBanner`): alchemy's `Dev · <stage>` banner reaches the run's log before the sidecar binds the port. In the saas fixture (`src/core/server/fixtures/apply-failed.log`) the gap is 18 seconds, against milliseconds of pipe latency. Without A1, start can return running while the first apply is in progress, because `applyOf` reads a log with no banner yet as `None`.
- **A2**: a live runner writes `record.json` within `RECORD_TIMEOUT` (30 s). A runner slower than that would be reported as exited while it still starts.
- Alchemy's lines all reach the log in the order printed. The pump splits each stream into lines and then merges them, which keeps order within each stream. If alchemy splits apply lines across stdout and stderr, two lines printed close together could swap.
- `ps` and `lsof` are on `PATH`. `start` checks first (`toolsPresent`) and fails with `ToolMissingError` before it reads a record or launches the runner, so a missing tool never reaches the modeled steps.
- The command's process group is modeled as one process: it dies whenever alchemy's supervisor dies. In the fixture command, `kill -TERM 0` runs right after `alchemy dev` exits.

**Left out**: concurrent starts or stops of one name, `stop`, `stopRecorded` and `rigging worktree`'s `stopAllServers` (and the `endMarked` calls in them and in `start`'s replacement of a dead run, which `server.test.ts` covers), an adopted start of an older run, a run log's roll to `.1` past 50 MiB (`sight` then reads only the lines after the roll), `ServerExitedError`'s output text and the diagnostic text, commands other than alchemy dev (they read by port alone), and timing such as the 3-minute deadline and the 1-second poll. `StartTimesOut` may fire on any poll. The rules are safety rules only: they say what a report means, not that start reports promptly.
