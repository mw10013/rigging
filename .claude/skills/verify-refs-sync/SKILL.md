---
name: verify-refs-sync
description: Model-check what `rigging refs sync` (project and global) leaves on disk against every interleaving of two project syncs, two global syncs, a SIGKILL at any step and a user who makes a folder at refs/<name>. Use when a change touches src/core/refs/lock.ts (exclusive, staging), src/core/refs/project.ts (decide, inspect, download, syncReference, sync, syncAll) or src/core/refs/global.ts (classification, entryAt, replace), or when a sync strands a lock, leaves a staging folder, or moves a folder it did not make.
---

# Verify `rigging refs sync`

## The promise

**Rule.** A sync never moves or deletes a folder it did not make, never leaves a half snapshot at refs/<name>, and anything a crashed sync leaves behind is cleaned up by the next sync without a person.

**Harm when it breaks.** A user's own checkout at refs/<name> is deleted while sync reports ok. Agents read a half tree. A SIGKILLed sync blocks every later sync until someone deletes a lock by hand, and full source trees pile up in hidden staging folders.

The model is `verification/refs-sync/RefsSync.tla`. Each rule is an invariant there:

| Invariant                 | It must be true that                                                                                |
| ------------------------- | --------------------------------------------------------------------------------------------------- |
| `NeverTouchesUnmanaged`   | a folder without `.ref.json` at refs/<name> or <root>/<name> is never moved or deleted              |
| `ReaderSeesWholeSnapshot` | refs/<name> and <root>/<name> are never a tree without its `.ref.json`                              |
| `PinnedSnapshotKept`      | a snapshot version another worktree pins is never moved away                                        |
| `OneSyncAtATime`          | at most one sync per directory (refs/ or the global root) holds the lock                            |
| `NeverDeletesLiveStaging` | a sync never deletes the staging folder of a sync that still runs                                   |
| `RecoverableAfterCrash`   | a sync that starts while no other sync of that directory runs gets the lock                         |
| `NoLeftoverStaging`       | when no sync runs, a staging folder remains only from a crash that no later sync has swept up after |
| `NoLeftoverLock`          | the same for `.sync-lock.<pid>.<host>` claims                                                       |

## Run it

```sh
vp run verify:refs-sync
```

It takes about 10 seconds. `verification/refs-sync/check.sh` runs TLC through `verification/tlc.sh`, with the Java and TLC that the root `mise.toml` pins. The first run installs them and needs the network. TLC's full output for each run goes to `$OUT`, a temp folder by default. The script does three things:

1. **Conformance.** `conformance.ts` runs the real `decide` from `project.ts` on every input the model can give it (refs/<name> missing, unmanaged or one of three versions; each wanted version; each set of other worktrees' pins: 144 rows), and the real `classification` from `global.ts` on 10 entries that stand for the model's four values (a symlink, a file, a `.git` checkout and so on). TLC then checks the model's `DecideFor` and `GClassify` against those answers, and that the rows cover every model input. A mismatch prints the rows that differ.
2. **Rules.** `main.cfg` checks the eight rules above and `TypeOK`. That is 1,234,800 distinct states.
3. **Staleness.** It diffs `lock.ts`, `project.ts` and `global.ts` against the sync commit below.

Exit 0 means every step passed and the covered code has not changed since the sync commit. Exit 1 means a check failed, and the output says which. Exit 2 means every check passed, but the covered code has changed since the sync commit. Conformance cannot see most of that code, so a 2 is not a pass. Do the review in "Does my change touch it?".

To try a model change without touching the repo copy, copy the `.tla` and `.cfg` files to a scratch folder, edit them there, and run `MODEL_DIR=<folder> verification/refs-sync/check.sh`. Conformance still runs against this checkout's code.

## Does my change touch it?

| Code                                                                                                                                       | Model                                                                                                                  | Kept in step by         |
| ------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------- | ----------------------- |
| `project.ts` `decide`                                                                                                                      | `DecideFor`, `Decide`                                                                                                  | conformance (automatic) |
| `global.ts` `classification`                                                                                                               | `GClassify`                                                                                                            | conformance (automatic) |
| `global.ts` `entryAt` (what is at the path)                                                                                                | the value of `gdest`                                                                                                   | reading                 |
| `project.ts` `inspect` (`.ref.json` read, folder exists)                                                                                   | `Found`                                                                                                                | reading                 |
| `lock.ts` `exclusive`: claim (`makeDirectory`), then `readDirectory` and `alive` per other claim, then the sweep, then `use`, then release | `PClaims`/`GClaims`, `PScans`/`GScans`, `PSweeps`/`GSweeps`, `PReleases`/`GReleases`                                   | reading                 |
| `project.ts` `syncReference`: `inspect`, `otherPins`, `decide`                                                                             | `PClassifies`                                                                                                          | reading                 |
| `project.ts` `download`: `Lock.staging`, curl and tar, `.ref.json`, `inspect` again, rename out, rename in, scope close                    | `PMakesStaging`, `PFetches`, `PFetchFails`, `PMarks`, `PRechecks`, `PSwapsOut`, `PSwapsIn`, `PCleansUp`                | reading                 |
| `global.ts` `replace`: `classify`, `Lock.staging`, `fill`, `.ref.json`, `classify` again, rename out, rename in, scope close               | `GClassifies`, `GMakesStaging`, `GFetches`, `GFetchFails`, `GMarks`, `GRechecks`, `GSwapsOut`, `GSwapsIn`, `GCleansUp` | reading                 |

**Sync commit: `b991e0856ea37350d039b46b42f68f1ac2069f54`.** At that commit the model was confirmed to describe the code above. To see what changed since then:

```sh
git diff b991e0856ea37350d039b46b42f68f1ac2069f54 -- src/core/refs/lock.ts src/core/refs/project.ts src/core/refs/global.ts
```

`check.sh` runs that diff as its last step, and it exits 2 when the diff is not empty. For every row marked "reading", open the changed code and the model action beside it, and check that the action still does what the code does, in the same order, with the same split into steps. In particular:

- `exclusive` makes its claim before it lists the claims. Listing first lets two syncs both take the lock (`OneSyncAtATime` breaks).
- Only a lock holder makes a staging folder, which is why the sweep may remove every one. A staging folder made outside `exclusive` breaks `NeverDeletesLiveStaging`.
- The staging scope closes inside `exclusive`'s `use`, so a sync removes its staging before its claim.
- A file write, a spawned process or a rename between two lines is a point where other processes move. Two code steps with one of these between them stay two model steps.

Move the sync commit forward, here and only here, only after you have confirmed that the model describes the code at the new commit and `check.sh` exits 0.

## Read a result

Read every TLC result with the pstack `/statechart` skill on a scratch copy of `RefsSync.tla` with `main.cfg`. `check.sh` prints only the action names of a path; the full trace is in `$OUT/main.out`.

To tell a real bug from a modeling error, replay the path against the real CLI, one step per action. `src/core/refs/lifecycle.test.ts` shows the pattern: a local bare repository answers `git ls-remote` (through `url.<base>.insteadOf`), and a fake `curl` on `PATH` records its parent's pid and waits for a `go` file, which stops the sync inside its download while it holds the lock and its staging folder exists. A test then SIGKILLs that pid, makes a folder, or starts a second sync. If the real code does not do what the path says, the model is wrong: fix the model, not the rule.

## When a change is meant to change behavior

1. Change the model action or operator that mirrors the code, in a scratch copy, and run it with `MODEL_DIR`.
2. If a rule breaks, read the path with `/statechart` and replay it. A new rule goes into the model as an invariant and into `main.cfg`.
3. Show the new or changed rule failing on a broken variant before you trust it passing.
4. Copy the model back, run `check.sh`, update the coverage table, and move the sync commit.

These broken variants were each confirmed to fail at the sync commit:

| Broken variant                                                                             | Fails                                                                                        |
| ------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------- |
| `decide` answers `Missing` with a refusal                                                  | conformance (`decide` rows)                                                                  |
| `decide` drops the pinned-elsewhere check                                                  | conformance (`decide` rows)                                                                  |
| `classification` drops the `.git` check                                                    | conformance (`classification` row)                                                           |
| `PRechecks` skips the reclassify and swaps out whatever is there (the code before the fix) | `NeverTouchesUnmanaged`                                                                      |
| `PFetches` goes straight to `recheck`, skipping `.ref.json`                                | `ReaderSeesWholeSnapshot`                                                                    |
| `DecideFor` drops `d \in others -> "Refuse"`                                               | `PinnedSnapshotKept`                                                                         |
| `PScans` ignores other claims                                                              | `OneSyncAtATime`, `NeverDeletesLiveStaging`                                                  |
| `PClaims` lists before it claims (the claim made in the next step)                         | `OneSyncAtATime`                                                                             |
| `PScans` counts a crashed sync's claim as live (the code before the fix)                   | `RecoverableAfterCrash`                                                                      |
| `PSweeps` keeps staging folders                                                            | `NoLeftoverStaging`                                                                          |
| `PSweeps` keeps dead claims                                                                | `NoLeftoverLock`                                                                             |
| `GlobalLocks = FALSE` (global syncs sweep without the lock)                                | `OneSyncAtATime`; with it removed, `NeverDeletesLiveStaging`, then `ReaderSeesWholeSnapshot` |

## Fixed findings

Each was a broken rule on the code before the fix, replayed by a test in `src/core/refs/lifecycle.test.ts`:

- **`RecoverableAfterCrash`**: a sync SIGKILLed after `mkdir refs/.sync-lock` left the lock, which recorded no owner, and every later project sync failed until a person removed it. Test: "a project sync killed while it downloads does not stop the next sync from taking the lock".
- **`NoLeftoverStaging`**: a SIGKILLed project or global sync left `.<name>-XXXXXX`, possibly holding the old snapshot. Tests: "… leaves no staging folder once the next sync has run", project and global.
- **`NeverTouchesUnmanaged`**: a project sync decided `Missing`, then downloaded; a folder the user made meanwhile was renamed into staging and deleted, and sync reported ok. Global syncs reclassified before the swap but, without a lock, two of them and a user could still lose a folder. Test: "a folder made at refs/<name> while a project sync downloads survives the sync".

## Scope

**Bounds** (`main.cfg`): two worktrees pinning different versions, one project sync in each, two global syncs of one name, each sync at most once, refs/<name> starting missing or at any of three versions. Any sync may crash at any step. A user may make a folder at a missing destination.

**Assumptions**:

- **One host.** A claim records its pid and host. A claim from another host is never taken over, so a refs/ directory shared across hosts (a network drive) is not supported: a crash there leaves a claim that the error message names, for a person to remove.
- **A dead pid stays dead.** A crashed sync's pid reused by another live process on the same host, as after a reboot, makes its claim look live. Syncs then fail naming that pid and the claim to remove, so a person must remove it.
- A user makes their own folder only where none exists. A user who replaces a managed folder in the instant between the reclassify and the rename is not modeled.
- Renaming a folder onto a non-empty folder fails, so the final rename never replaces a user's files. It can replace an empty folder made between the reclassify and the rename.

**Left out**: `init` (the `.gitignore`, `info/exclude` and the worktree's `refs` link), `status`, the archive temp file the global download keeps in the OS temp folder, versions of rigging before the lock (their `refs/.sync-lock` is ignored, not removed), and timing.
