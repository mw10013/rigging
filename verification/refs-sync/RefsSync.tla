----------------------------- MODULE RefsSync -----------------------------
(***************************************************************************)
(* What `rigging refs sync` leaves on disk, across crashes and concurrent *)
(* runs. Code: src/core/refs/lock.ts (exclusive), src/core/refs/project.ts *)
(* (decide, syncReference, download) and src/core/refs/global.ts          *)
(* (classification, replace).                                             *)
(*                                                                         *)
(* Both paths take the same lock: in refs/ for a project sync, in the     *)
(* global root for a global one. A sync makes its claim, a folder         *)
(* .sync-lock.<pid>.<host>, then lists the claims. Another live claim     *)
(* (a pid alive on this host, or any other host's claim) makes it remove  *)
(* its own and fail; otherwise it holds the lock. Holding it, it removes  *)
(* dead claims and every staging folder, since only a holder makes one.   *)
(* It stages in .<name>-XXXXXX, reclassifies refs/<name> just before the  *)
(* swap, and removes its claim when it ends.                              *)
(*                                                                         *)
(* A crash is SIGKILL, OOM or power loss: the process stops and no        *)
(* finalizer runs, so its claim and staging folder stay. An ordinary      *)
(* failure (curl, tar, a failed rename) runs every finalizer.             *)
(*                                                                         *)
(* A folder's content is one value: "user" is a folder without .ref.json  *)
(* (a user's checkout or files), a version is a complete snapshot with    *)
(* its .ref.json, "partial" is a tree without one, "managed" is a global  *)
(* copy with its .ref.json.                                               *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets

CONSTANTS
  UserMakesFolders, \* a user may put a folder of their own at a missing destination
  GlobalLocks       \* global syncs take the lock in the global root

\* The bounds: two worktrees that pin different versions, one project sync
\* in each, and two global syncs of one name. Each sync runs at most once.
\* v3 is a snapshot no worktree pins any more, so a sync may replace it.
Versions == {"v1", "v2", "v3"}
Worktrees == {"w1", "w2"}
Pin == [w \in Worktrees |-> IF w = "w1" THEN "v2" ELSE "v1"]
ProjectProcs == {"p1", "p2"}
WorktreeOf == [p \in ProjectProcs |-> IF p = "p1" THEN "w1" ELSE "w2"]
GlobalProcs == {"g1", "g2"}

Running == {"claim", "scan", "sweep", "classify", "mktemp", "fetch", "mark",
            "recheck", "swapOut", "swapIn", "cleanup", "release"}
Stopped == {"idle", "done", "crashed"}
\* Steps a sync takes only while it holds the lock.
Holding == Running \ {"claim", "scan"}

VARIABLES
  \* project path
  ppc,         \* each project sync's step
  claims,      \* the syncs whose .sync-lock.<pid>.<host> is in refs/
  dest,        \* refs/<name>: "none" | "user" | "partial" | a version
  stage,       \* <staging>/contents: "none" (no staging folder) | "empty" | "full" | "marked" | "moved"
  backup,      \* <staging>/previous: "none" or what was moved there
  pexists,     \* the recheck saw a snapshot at refs/<name>
  \* global path
  gpc,
  gclaims,
  gdest,       \* <root>/<name>: "none" | "user" | "partial" | "managed"
  gstage,
  gbackup,
  gexists,     \* the recheck saw a managed copy (replace's `exists`)
  \* history, for the rules only
  touchedUser, replacedPinned, sweptLive, blockedAlone,
  crashedSinceSweep, gcrashedSinceSweep

vars == <<ppc, claims, dest, stage, backup, pexists, gpc, gclaims, gdest,
          gstage, gbackup, gexists, touchedUser, replacedPinned, sweptLive,
          blockedAlone, crashedSinceSweep, gcrashedSinceSweep>>
pvars == <<ppc, claims, dest, stage, backup, pexists, crashedSinceSweep>>
gvars == <<gpc, gclaims, gdest, gstage, gbackup, gexists, gcrashedSinceSweep>>
history == <<touchedUser, replacedPinned, sweptLive, blockedAlone>>

Want(p) == Pin[WorktreeOf[p]]

(* The decisions. conformance.ts checks DecideFor against project.ts's     *)
(* `decide` and GClassify against global.ts's `classification`.            *)

Found(d) ==
  IF d = "none" THEN "Missing"
  ELSE IF d \in Versions THEN "Snapshot"
  ELSE "Unmanaged"

\* `decide(found, want, others)`: others is the set of versions the other
\* worktrees pin.
DecideFor(d, want, others) ==
  CASE Found(d) = "Missing"   -> "Download"
    [] Found(d) = "Unmanaged" -> "Refuse"
    [] d = want               -> "Reuse"
    [] d \in others           -> "Refuse"
    [] OTHER                  -> "Download"

OthersPin(p, v) == \E w \in Worktrees \ {WorktreeOf[p]} : Pin[w] = v

Decide(p, d) ==
  DecideFor(d, Want(p), {Pin[w] : w \in Worktrees \ {WorktreeOf[p]}})

\* global.ts classification: a symlink, a non-directory, a .git checkout or
\* a folder without .ref.json is Unmanaged.
GClassify(d) ==
  CASE d = "none"    -> "Missing"
    [] d = "managed" -> "Managed"
    [] OTHER         -> "Unmanaged"

Init ==
  /\ ppc = [p \in ProjectProcs |-> "idle"]
  /\ claims = {}
  /\ dest \in {"none"} \cup Versions
  /\ stage = [p \in ProjectProcs |-> "none"]
  /\ backup = [p \in ProjectProcs |-> "none"]
  /\ pexists = [p \in ProjectProcs |-> FALSE]
  /\ gpc = [g \in GlobalProcs |-> "idle"]
  /\ gclaims = {}
  /\ gdest \in {"none", "managed"}
  /\ gstage = [g \in GlobalProcs |-> "none"]
  /\ gbackup = [g \in GlobalProcs |-> "none"]
  /\ gexists = [g \in GlobalProcs |-> FALSE]
  /\ touchedUser = FALSE
  /\ replacedPinned = FALSE
  /\ sweptLive = FALSE
  /\ blockedAlone = FALSE
  /\ crashedSinceSweep = FALSE
  /\ gcrashedSinceSweep = FALSE

---------------------------------------------------------------------------
(* Project path: project.ts sync, inside lock.ts exclusive(refs)           *)

Go(p, from, to) == ppc[p] = from /\ ppc' = [ppc EXCEPT ![p] = to]

\* sync: load, init (gitignore, refs/, the worktree's link). No effect on
\* refs/<name>; the user starts a sync.
PStarts(p) ==
  /\ Go(p, "idle", "claim")
  /\ UNCHANGED <<claims, dest, stage, backup, pexists, crashedSinceSweep, gvars, history>>

\* exclusive: makeDirectory(.sync-lock.<pid>.<host>, recursive)
PClaims(p) ==
  /\ Go(p, "claim", "scan")
  /\ claims' = claims \cup {p}
  /\ UNCHANGED <<dest, stage, backup, pexists, crashedSinceSweep, gvars, history>>

\* exclusive: readDirectory, then a live claim other than its own (kill -0
\* on this host) makes it remove its claim and fail with a RefError.
PScans(p) ==
  /\ ppc[p] = "scan"
  /\ IF \E q \in claims \ {p} : ppc[q] # "crashed"
       THEN /\ ppc' = [ppc EXCEPT ![p] = "done"]
            /\ claims' = claims \ {p}
            /\ blockedAlone' =
                 (blockedAlone \/ \A q \in ProjectProcs \ {p} : ppc[q] \in Stopped)
       ELSE /\ ppc' = [ppc EXCEPT ![p] = "sweep"]
            /\ UNCHANGED <<claims, blockedAlone>>
  /\ UNCHANGED <<dest, stage, backup, pexists, crashedSinceSweep, gvars,
                 touchedUser, replacedPinned, sweptLive>>

\* exclusive, holding the lock: remove dead claims and every staging
\* folder (and the `previous` inside it).
PSweeps(p) ==
  /\ Go(p, "sweep", "classify")
  /\ claims' = {q \in claims : ppc[q] # "crashed"}
  /\ stage' = [q \in ProjectProcs |-> IF q = p THEN stage[q] ELSE "none"]
  /\ backup' = [q \in ProjectProcs |-> IF q = p THEN backup[q] ELSE "none"]
  /\ sweptLive' =
       (sweptLive \/ \E q \in ProjectProcs \ {p} :
                       stage[q] # "none" /\ ppc[q] # "crashed")
  /\ touchedUser' = (touchedUser \/ \E q \in ProjectProcs \ {p} : backup[q] = "user")
  /\ crashedSinceSweep' = FALSE
  /\ UNCHANGED <<dest, pexists, gvars, replacedPinned, blockedAlone>>

\* syncReference: inspect, otherPins, decide.
PClassifies(p) ==
  /\ ppc[p] = "classify"
  /\ ppc' = [ppc EXCEPT ![p] =
               IF Decide(p, dest) = "Download" THEN "mktemp" ELSE "release"]
  /\ UNCHANGED <<claims, dest, stage, backup, pexists, crashedSinceSweep, gvars, history>>

\* download: makeTempDirectoryScoped(refs, .<name>-), makeDirectory(contents)
PMakesStaging(p) ==
  /\ Go(p, "mktemp", "fetch")
  /\ stage' = [stage EXCEPT ![p] = "empty"]
  /\ UNCHANGED <<claims, dest, backup, pexists, crashedSinceSweep, gvars, history>>

\* download: curl -o source.tar.gz, tar -xzf -C contents
PFetches(p) ==
  /\ Go(p, "fetch", "mark")
  /\ stage' = [stage EXCEPT ![p] = "full"]
  /\ UNCHANGED <<claims, dest, backup, pexists, crashedSinceSweep, gvars, history>>

\* curl or tar fails: the staging scope's finalizer runs (cleanup next)
PFetchFails(p) ==
  /\ Go(p, "fetch", "cleanup")
  /\ UNCHANGED <<claims, dest, stage, backup, pexists, crashedSinceSweep, gvars, history>>

\* download: writeFileString(contents/.ref.json)
PMarks(p) ==
  /\ Go(p, "mark", "recheck")
  /\ stage' = [stage EXCEPT ![p] = "marked"]
  /\ UNCHANGED <<claims, dest, backup, pexists, crashedSinceSweep, gvars, history>>

\* download: inspect(destination) again; Unmanaged -> RefError
PRechecks(p) ==
  /\ ppc[p] = "recheck"
  /\ ppc' = [ppc EXCEPT ![p] =
               IF Found(dest) = "Unmanaged" THEN "cleanup" ELSE "swapOut"]
  /\ pexists' = [pexists EXCEPT ![p] = (Found(dest) = "Snapshot")]
  /\ UNCHANGED <<claims, dest, stage, backup, crashedSinceSweep, gvars, history>>

\* download: if the recheck saw a snapshot, rename(destination, previous).
\* It renames whatever is there now; a missing destination fails the rename.
PSwapsOut(p) ==
  /\ ppc[p] = "swapOut"
  /\ IF ~pexists[p]
       THEN /\ ppc' = [ppc EXCEPT ![p] = "swapIn"]
            /\ UNCHANGED <<backup, dest, touchedUser, replacedPinned>>
       ELSE IF dest = "none"
       THEN /\ ppc' = [ppc EXCEPT ![p] = "cleanup"]
            /\ UNCHANGED <<backup, dest, touchedUser, replacedPinned>>
       ELSE /\ ppc' = [ppc EXCEPT ![p] = "swapIn"]
            /\ backup' = [backup EXCEPT ![p] = dest]
            /\ dest' = "none"
            /\ touchedUser' = (touchedUser \/ dest = "user")
            /\ replacedPinned' = (replacedPinned \/
                                  (dest \in Versions /\ OthersPin(p, dest)))
  /\ UNCHANGED <<claims, stage, pexists, crashedSinceSweep, gvars, sweptLive, blockedAlone>>

\* download: rename(contents, destination); onError rename(previous,
\* destination) |> orDie. Renaming a folder onto a non-empty one fails, so
\* a folder at refs/<name> fails both renames; the defect still runs the
\* scope's finalizer.
PSwapsIn(p) ==
  /\ Go(p, "swapIn", "cleanup")
  /\ IF dest = "none"
       THEN /\ dest' = IF stage[p] = "marked" THEN Want(p) ELSE "partial"
            /\ stage' = [stage EXCEPT ![p] = "moved"]
       ELSE UNCHANGED <<dest, stage>>
  /\ UNCHANGED <<claims, backup, pexists, crashedSinceSweep, gvars, history>>

\* makeTempDirectoryScoped's finalizer: remove(staging, recursive), which
\* deletes contents and previous with it.
PCleansUp(p) ==
  /\ Go(p, "cleanup", "release")
  /\ stage' = [stage EXCEPT ![p] = "none"]
  /\ backup' = [backup EXCEPT ![p] = "none"]
  /\ touchedUser' = (touchedUser \/ backup[p] = "user")
  /\ UNCHANGED <<claims, dest, pexists, crashedSinceSweep, gvars,
                 replacedPinned, sweptLive, blockedAlone>>

\* exclusive's release: remove its claim
PReleases(p) ==
  /\ Go(p, "release", "done")
  /\ claims' = claims \ {p}
  /\ UNCHANGED <<dest, stage, backup, pexists, crashedSinceSweep, gvars, history>>

\* SIGKILL at any step: no finalizer runs.
PCrashes(p) ==
  /\ ppc[p] \in Running
  /\ ppc' = [ppc EXCEPT ![p] = "crashed"]
  /\ crashedSinceSweep' = TRUE
  /\ UNCHANGED <<claims, dest, stage, backup, pexists, gvars, history>>

\* A user puts their own folder at a missing refs/<name> (a clone, a copy).
UserMakesFolder ==
  /\ UserMakesFolders /\ dest = "none"
  /\ dest' = "user"
  /\ UNCHANGED <<ppc, claims, stage, backup, pexists, crashedSinceSweep, gvars, history>>

---------------------------------------------------------------------------
(* Global path: global.ts replace, inside lock.ts exclusive(root)          *)

GGo(g, from, to) == gpc[g] = from /\ gpc' = [gpc EXCEPT ![g] = to]

\* Without GlobalLocks, a global sync takes no lock and sweeps at once.
GStarts(g) ==
  /\ GGo(g, "idle", IF GlobalLocks THEN "claim" ELSE "sweep")
  /\ UNCHANGED <<gclaims, gdest, gstage, gbackup, gexists, gcrashedSinceSweep, pvars, history>>

GClaims(g) ==
  /\ GGo(g, "claim", "scan")
  /\ gclaims' = gclaims \cup {g}
  /\ UNCHANGED <<gdest, gstage, gbackup, gexists, gcrashedSinceSweep, pvars, history>>

GScans(g) ==
  /\ gpc[g] = "scan"
  /\ IF \E h \in gclaims \ {g} : gpc[h] # "crashed"
       THEN /\ gpc' = [gpc EXCEPT ![g] = "done"]
            /\ gclaims' = gclaims \ {g}
            /\ blockedAlone' =
                 (blockedAlone \/ \A h \in GlobalProcs \ {g} : gpc[h] \in Stopped)
       ELSE /\ gpc' = [gpc EXCEPT ![g] = "sweep"]
            /\ UNCHANGED <<gclaims, blockedAlone>>
  /\ UNCHANGED <<gdest, gstage, gbackup, gexists, gcrashedSinceSweep, pvars,
                 touchedUser, replacedPinned, sweptLive>>

GSweeps(g) ==
  /\ GGo(g, "sweep", "classify")
  /\ gclaims' = {h \in gclaims : gpc[h] # "crashed"}
  /\ gstage' = [h \in GlobalProcs |-> IF h = g THEN gstage[h] ELSE "none"]
  /\ gbackup' = [h \in GlobalProcs |-> IF h = g THEN gbackup[h] ELSE "none"]
  /\ sweptLive' =
       (sweptLive \/ \E h \in GlobalProcs \ {g} :
                       gstage[h] # "none" /\ gpc[h] # "crashed")
  /\ touchedUser' = (touchedUser \/ \E h \in GlobalProcs \ {g} : gbackup[h] = "user")
  /\ gcrashedSinceSweep' = FALSE
  /\ UNCHANGED <<gdest, gexists, pvars, replacedPinned, blockedAlone>>

\* replace: classification(destination); Unmanaged -> GlobalRefError before
\* any staging exists.
GClassifies(g) ==
  /\ gpc[g] = "classify"
  /\ gpc' = [gpc EXCEPT ![g] =
               IF GClassify(gdest) = "Unmanaged" THEN "release" ELSE "mktemp"]
  /\ UNCHANGED <<gclaims, gdest, gstage, gbackup, gexists, gcrashedSinceSweep, pvars, history>>

\* replace: makeTempDirectoryScoped(root, .<name>-), makeDirectory(contents)
GMakesStaging(g) ==
  /\ GGo(g, "mktemp", "fetch")
  /\ gstage' = [gstage EXCEPT ![g] = "empty"]
  /\ UNCHANGED <<gclaims, gdest, gbackup, gexists, gcrashedSinceSweep, pvars, history>>

\* replace: fill(contents) (download: curl, tar)
GFetches(g) ==
  /\ GGo(g, "fetch", "mark")
  /\ gstage' = [gstage EXCEPT ![g] = "full"]
  /\ UNCHANGED <<gclaims, gdest, gbackup, gexists, gcrashedSinceSweep, pvars, history>>

GFetchFails(g) ==
  /\ GGo(g, "fetch", "cleanup")
  /\ UNCHANGED <<gclaims, gdest, gstage, gbackup, gexists, gcrashedSinceSweep, pvars, history>>

\* replace: writeFileString(contents/.ref.json)
GMarks(g) ==
  /\ GGo(g, "mark", "recheck")
  /\ gstage' = [gstage EXCEPT ![g] = "marked"]
  /\ UNCHANGED <<gclaims, gdest, gbackup, gexists, gcrashedSinceSweep, pvars, history>>

\* replace: classification(destination) again; Unmanaged -> error
GRechecks(g) ==
  /\ gpc[g] = "recheck"
  /\ gpc' = [gpc EXCEPT ![g] =
               IF GClassify(gdest) = "Unmanaged" THEN "cleanup" ELSE "swapOut"]
  /\ gexists' = [gexists EXCEPT ![g] = (GClassify(gdest) = "Managed")]
  /\ UNCHANGED <<gclaims, gdest, gstage, gbackup, gcrashedSinceSweep, pvars, history>>

\* replace: if exists rename(destination, previous)
GSwapsOut(g) ==
  /\ gpc[g] = "swapOut"
  /\ IF ~gexists[g]
       THEN /\ gpc' = [gpc EXCEPT ![g] = "swapIn"]
            /\ UNCHANGED <<gdest, gbackup, touchedUser>>
       ELSE IF gdest = "none"
       THEN /\ gpc' = [gpc EXCEPT ![g] = "cleanup"]
            /\ UNCHANGED <<gdest, gbackup, touchedUser>>
       ELSE /\ gpc' = [gpc EXCEPT ![g] = "swapIn"]
            /\ gbackup' = [gbackup EXCEPT ![g] = gdest]
            /\ gdest' = "none"
            /\ touchedUser' = (touchedUser \/ gdest = "user")
  /\ UNCHANGED <<gclaims, gstage, gexists, gcrashedSinceSweep, pvars,
                 replacedPinned, sweptLive, blockedAlone>>

\* replace: rename(contents, destination); onError rename(previous,
\* destination) |> orDie. Both fail onto an existing folder.
GSwapsIn(g) ==
  /\ GGo(g, "swapIn", "cleanup")
  /\ IF gdest = "none"
       THEN /\ gdest' = IF gstage[g] = "marked" THEN "managed" ELSE "partial"
            /\ gstage' = [gstage EXCEPT ![g] = "moved"]
       ELSE UNCHANGED <<gdest, gstage>>
  /\ UNCHANGED <<gclaims, gbackup, gexists, gcrashedSinceSweep, pvars, history>>

\* makeTempDirectoryScoped's finalizer removes staging, previous included.
GCleansUp(g) ==
  /\ GGo(g, "cleanup", "release")
  /\ gstage' = [gstage EXCEPT ![g] = "none"]
  /\ gbackup' = [gbackup EXCEPT ![g] = "none"]
  /\ touchedUser' = (touchedUser \/ gbackup[g] = "user")
  /\ UNCHANGED <<gclaims, gdest, gexists, gcrashedSinceSweep, pvars,
                 replacedPinned, sweptLive, blockedAlone>>

GReleases(g) ==
  /\ GGo(g, "release", "done")
  /\ gclaims' = gclaims \ {g}
  /\ UNCHANGED <<gdest, gstage, gbackup, gexists, gcrashedSinceSweep, pvars, history>>

GCrashes(g) ==
  /\ gpc[g] \in Running
  /\ gpc' = [gpc EXCEPT ![g] = "crashed"]
  /\ gcrashedSinceSweep' = TRUE
  /\ UNCHANGED <<gclaims, gdest, gstage, gbackup, gexists, pvars, history>>

UserMakesGlobalFolder ==
  /\ UserMakesFolders /\ gdest = "none"
  /\ gdest' = "user"
  /\ UNCHANGED <<gpc, gclaims, gstage, gbackup, gexists, gcrashedSinceSweep, pvars, history>>

---------------------------------------------------------------------------

\* Every sync has stopped and nothing else moves.
Settled ==
  /\ \A p \in ProjectProcs : ppc[p] \in Stopped
  /\ \A g \in GlobalProcs : gpc[g] \in Stopped
  /\ UNCHANGED vars

Next ==
  \/ \E p \in ProjectProcs :
       \/ PStarts(p) \/ PClaims(p) \/ PScans(p) \/ PSweeps(p)
       \/ PClassifies(p) \/ PMakesStaging(p) \/ PFetches(p)
       \/ PFetchFails(p) \/ PMarks(p) \/ PRechecks(p) \/ PSwapsOut(p)
       \/ PSwapsIn(p) \/ PCleansUp(p) \/ PReleases(p) \/ PCrashes(p)
  \/ \E g \in GlobalProcs :
       \/ GStarts(g) \/ GClaims(g) \/ GScans(g) \/ GSweeps(g)
       \/ GClassifies(g) \/ GMakesStaging(g) \/ GFetches(g)
       \/ GFetchFails(g) \/ GMarks(g) \/ GRechecks(g) \/ GSwapsOut(g)
       \/ GSwapsIn(g) \/ GCleansUp(g) \/ GReleases(g) \/ GCrashes(g)
  \/ UserMakesFolder \/ UserMakesGlobalFolder
  \/ Settled

Spec == Init /\ [][Next]_vars

---------------------------------------------------------------------------
(* The rules.                                                              *)

Quiet ==
  /\ \A p \in ProjectProcs : ppc[p] \in Stopped
  /\ \A g \in GlobalProcs : gpc[g] \in Stopped

\* A folder without .ref.json is never moved or deleted. [user data lost]
NeverTouchesUnmanaged == ~touchedUser

\* refs/<name> (and <root>/<name>) is never a tree without its .ref.json
\* that a sync put there. [agents read a half tree]
ReaderSeesWholeSnapshot == dest # "partial" /\ gdest # "partial"

\* A snapshot version another worktree pins is never moved away.
\* [that worktree's refs/<name> vanishes or changes version under it]
PinnedSnapshotKept == ~replacedPinned

\* At most one sync per directory holds the lock. [two syncs swap the same
\* refs/<name>, and one moves the other's work or the user's folder]
OneSyncAtATime ==
  /\ \A p, q \in ProjectProcs : ppc[p] \in Holding /\ ppc[q] \in Holding => p = q
  /\ \A g, h \in GlobalProcs : gpc[g] \in Holding /\ gpc[h] \in Holding => g = h

\* A sweep never deletes the staging folder of a sync that is still
\* running. [a live sync loses its download, or the old snapshot it keeps]
NeverDeletesLiveStaging == ~sweptLive

\* A sync that starts while no other sync of that directory runs gets the
\* lock. [every later sync fails until someone removes the lock by hand]
RecoverableAfterCrash == ~blockedAlone

\* When no sync runs, a staging folder remains only from a crash that no
\* later sync has swept up after. [a full source tree, and maybe the old
\* snapshot, left in refs/.<name>-XXXXXX for good]
NoLeftoverStaging ==
  /\ Quiet /\ ~crashedSinceSweep => \A p \in ProjectProcs : stage[p] = "none"
  /\ Quiet /\ ~gcrashedSinceSweep => \A g \in GlobalProcs : gstage[g] = "none"

\* The same for claims. [.sync-lock.* folders pile up]
NoLeftoverLock ==
  /\ Quiet /\ ~crashedSinceSweep => claims = {}
  /\ Quiet /\ ~gcrashedSinceSweep => gclaims = {}

Values == {"none", "user", "partial"} \cup Versions

TypeOK ==
  /\ ppc \in [ProjectProcs -> Running \cup Stopped]
  /\ claims \subseteq ProjectProcs
  /\ dest \in Values
  /\ stage \in [ProjectProcs -> {"none", "empty", "full", "marked", "moved"}]
  /\ backup \in [ProjectProcs -> Values]
  /\ pexists \in [ProjectProcs -> BOOLEAN]
  /\ gpc \in [GlobalProcs -> Running \cup Stopped]
  /\ gclaims \subseteq GlobalProcs
  /\ gdest \in {"none", "user", "partial", "managed"}
  /\ gstage \in [GlobalProcs -> {"none", "empty", "full", "marked", "moved"}]
  /\ gbackup \in [GlobalProcs -> {"none", "user", "partial", "managed"}]
  /\ gexists \in [GlobalProcs -> BOOLEAN]
=============================================================================
