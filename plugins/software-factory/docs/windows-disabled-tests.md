# Windows-disabled tests

These tests fail on Windows today and are disabled there with
`it.skipIf(process.platform === "win32")` (or an equivalent widened
`skipIf` condition), pending full Windows compatibility. They run
normally on Linux and macOS. Regenerate this list from the Windows CI
leg's failures; re-enable each test as its root cause is fixed.

CI evidence: run 49421565657, Windows job failures on head `842955e05`
(218 tests in 94 files).

## File-level quarantine

Whole files may be quarantined per platform in `config/test-quarantine.json`,
which holds `windows`/`linux`/`darwin` lists of `{file, reason, owner}`
entries. The tests gate omits the host platform's quarantined files from
suite and unfocused runs, printing
`tests gate: quarantined on <platform>: <n> file(s)`.
`scripts/check-test-suites.ts` validates entries (well-formed, existing
files, no duplicates). This file-level mechanism keeps the fast gate green
while owners re-enable quarantined files, and the per-test `it.skipIf`
registry below remains for single cases.

## test/cli/bootstrap-dispatch.test.ts (3)

- dispatch logic > recreates the worktree when its registration outlived the directory
- dispatch shell defaults > defaults the logs dir when FACTORY_BOOTSTRAP_RUNS is empty
- dispatch shell defaults > defaults the slot dir when FACTORY_SLOT_DIR is empty

## test/cli/clean.test.ts (2)

- factory clean > keeps a landed goal's dirty checkout and reports why
- factory clean > removes terminal worktrees, temp files and old sessions, and keeps live work

## test/cli/e2e.test.ts (1)

- CLI end to end — init, steer, run, status > initializes, steers, runs, reports and closes a goal with the fake harness

## test/cli/lock.test.ts (3)

- Run lock edge cases > recovers from a crash-left takeover marker without operator cleanup
- Run lock edge cases > treats a reused PID across Linux boot/tick identity as stale while respecting a live holder
- Run lock edge cases > treats a reused PID with an older start identity as stale

## test/cli/shakedown.test.ts (2)

- makeShakedownRepo > creates an initial green git repository at dest
- makeShakedownRepo > fails loudly when bun test fails before committing

## test/core/window-observer.test.ts (1)

- window observer (live Windows capture) > registers both control rounds and never sights a hidden console

## test/git-exec.test.ts (1)

- Hardened git execution (§2, §7) > throws GitError when a git command exceeds timeoutSec

## test/git/branch-status.test.ts (1)

- spawn count > reads branch, head and status in one git spawn

## test/harness/frontmatter-lsp.test.ts (1)

- task frontmatter LSP protocol > answers initialize and publishes diagnostics on open and change

## test/helpers/stub-exe.test.ts (2)

- writeStubExecutable > runs two different scripts from one cached runner, compiling nothing for the second
- writeStubExecutable bun shims > runs a PATH-first bun stub once with arguments intact through paths with spaces

## test/helpers/tmp-repo.test.ts (1)

- createTmpRepo > routes the repo, its worktrees and git's TMPDIR through tmpBase

## test/helpers/tmp.test.ts (2)

- makeTmp > falls back to the host temp root when TMPDIR sits inside a git repository
- makeTmp > falls back to the host temp root when TMPDIR sits under a .factory directory

## test/kernel/agent-timeout-single-grace.test.ts (1)

- one settle grace per timed-out or cancelled turn > reaps a cooperative orphan's seam child before the turn settles

## test/kernel/base-follow.test.ts (6)

- launch follows base advances into the integration branch > aborts a conflicting base, replaces the previous stop badge and names the paths
- launch follows base advances into the integration branch > fast-forwards an existing integration branch and then no-ops while base is an ancestor
- launch follows base advances into the integration branch > makes a merge commit when the integration branch has moved on
- launch follows base advances into the integration branch > merges cleanly when the integration branch squashed the same base delta
- launch follows base advances into the integration branch > recovers a crash-sealed merge before following the base
- launch follows base advances into the integration branch > reports git's stderr when the target repo refuses a non-fast-forward merge

## test/kernel/base-red-signatures-inherited-red.test.ts (1)

- inherited red is matched per signature, not per gate > records the baseline root its gate ran from so a task worktree matches

## test/kernel/base-red-signatures.test.ts (2)

- inherited red is matched per signature, not per gate > attaches the run root to a gate check so below-root paths stay distinct
- inherited red is matched per signature, not per gate > matches a shell-only gate across roots and still fails a new error line

## test/kernel/base-sync-resolve.test.ts (1)

- parked continuation syncs to the integration head > parks empty-diff when a red-checks fix turn after a base-advance writes nothing, never merges

## test/kernel/base-sync.test.ts (2)

- parked continuation syncs to the integration head > does not resync a continuation worktree that already exists
- parked continuation syncs to the integration head > parks base-conflict when markers remain after the first resolve turn

## test/kernel/baseline-follow.test.ts (1)

- inherited-red baseline debt > re-runs a stale baseline record instead of reusing it

## test/kernel/batched-state-reads.test.ts (3)

- ensureWorktreeSetup probes git-dir and HEAD^{tree} in one rev-parse > clean, no lockfile: marker keyed on the tree, one rev-parse
- syncBranch reads HEAD and MERGE_HEAD in one rev-parse > clean: current, one worktree rev-parse
- syncBranch reads HEAD and MERGE_HEAD in one rev-parse > mid-merge: reports the in-flight MERGE_HEAD as conflict

## test/kernel/boundary-pack.test.ts (1)

- boundary context pack > writes the pack where the architect record measures it

## test/kernel/boundary-session.test.ts (1)

- architect session continuity > stores the compacted ref, re-derives it after a restart, and backfills a missing summary

## test/kernel/checker-prompt-paths.test.ts (6)

- plan-check prompt paths > at a boundary its PM rung names no pack left at the iteration's path
- plan-check prompt paths > at a boundary names no pack path and only paths that exist when it runs
- plan-check prompt paths > mid-iteration epic checker names the written epic pack
- plan-check prompt paths > mid-iteration epic checker with no epic pack written names none
- plan-check prompt paths > path check catches a goal schema the PM prompt names when it is absent
- plan-check prompt paths > path check catches the run config the PM prompt names when it is absent

## test/kernel/cicd-repair-gates.test.ts (1)

- a repair task's gates > run the tests the repair owns while other tasks' gates still skip them

## test/kernel/containment-approve.test.ts (6)

- containment approve settle > decider approve merges a diverged branch-switching turn's work onto the task branch
- containment approve settle > decider approve of a diverged turn that conflicts on settle parks containment instead of merging
- containment approve settle multi-repo > decider approve merges a primary-repo branch switch onto its task branch
- containment approve settle multi-repo > decider approve merges a secondary-repo branch switch onto its task branch
- containment approve settle multi-repo > decider approve merges both repos' branch switches on the repo-xml backend
- containment approve settle multi-repo > kernel layout: decider approve merges a secondary-repo branch switch onto its task branch

## test/kernel/containment.test.ts (2)

- agent containment > a decider approve lands a branch-switching turn's work and does not re-raise the same finding
- agent containment > contains a turn that tries to rewrite a sealed record

## test/kernel/dev-cicd-concern-flaky-fallback.test.ts (2)

- dev CI/CD concern flaky declared tests gate > routes a still-red flaky concern to the architect instead of an infra stop
- dev CI/CD concern flaky runner lookup and fallback > falls back to the declared tests gate when no runner exists

## test/kernel/dev-cicd-concern-pipeline-spike.test.ts (3)

- dev CI/CD concern pipeline and spike dispatch > dispatches devPipeline in the raising worktree, starts the spike while the pipeline is open, keeps the in-flight turn, blocks waiting dev turns, and unblocks on "fixed"
- dev CI/CD concern pipeline and spike dispatch > dispatches devPipeline in the raising worktree, starts the spike while the pipeline is open, keeps the in-flight turn, blocks waiting dev turns, and unblocks on "ok"
- dev CI/CD concern pipeline and spike dispatch > dispatches devPipeline in the raising worktree, starts the spike while the pipeline is open, keeps the in-flight turn, blocks waiting dev turns, and unblocks on "temporary workaround"

## test/kernel/dispatch.test.ts (1)

- dispatch admission > runs separate subscriptions in parallel within the overall limit

## test/kernel/epic-drain-checker-round.test.ts (2)

- epic drain from an epic checker round > does not drain an epic whose checker stops on infra
- epic drain from an epic checker round > runs a status-only epic round and drains only the epic it sends to its architect

## test/kernel/epic-drain-roster-resume.test.ts (1)

- drained-epic roster across a resume > names the iteration before the resumed front phase in its boundary pack

## test/kernel/epic-drain-surfacing.test.ts (2)

- epic drain surfacing > keeps a drained epic's cause across a relaunch into the next boundary pack
- epic drain surfacing > lists both drained epics with causes and latest reports in the next iteration's pack

## test/kernel/epic-drain-wave-end-steer.test.ts (2)

- epic drain from a wave-end steer > keeps the goal drain when a wave-end scan finds a goal-wide urgent steer after an epic one
- epic drain from a wave-end steer > routes an epic urgent steer that lands during a wave-end turn to that epic alone

## test/kernel/flow-delivery-standalone-upscope-same-launch.test.ts (1)

- standalone same-launch upscope > reaches the architect in the same launch with the kept branch and concerns in the pack

## test/kernel/gate-export.test.ts (1)

- package-only export gate > defaults the tree root to the git toplevel of the invoking directory

## test/kernel/gate-parallel.test.ts (1)

- gate runs across worktrees > gives each worktree its own declared env dirs

## test/kernel/gate-processes.test.ts (5)

- gate process tree lifecycle > kills a cancelled gate's whole process group
- gate process tree lifecycle > kills a timed-out gate's whole process group
- gate process tree lifecycle > leaves a dead launch's gate tree to the takeover sweep when the worktree is removed
- gate process tree lifecycle > removes a task worktree without leaving its running gate behind
- gate process tree lifecycle > spares a concurrent gate's tracked group in the same worktree

## test/kernel/goal-branch-from-current.test.ts (1)

- goal branch cuts from current checkout without touching it > follows advances on the feature branch it was cut from even after the user switches branches

## test/kernel/goal-worktree-cleanup.test.ts (7)

- landed goals drop their worktrees > a deleted-branch goal with registered entries is removed; a queued goal without entries keeps its dirs
- landed goals drop their worktrees > a dirty landed goal checkout is kept
- landed goals drop their worktrees > a multi-commit squash landed before main advanced reads as landed; genuinely unlanded changes stay
- landed goals drop their worktrees > a squash landing with the local branch retained reads as landed; clean worktrees go, dirty ones stay
- landed goals drop their worktrees > per-goal landed removal drops the landed goal and keeps the live one
- landed goals drop their worktrees > startup drops a landed goal's worktrees while a live goal's remain
- landed goals drop their worktrees > startup prunes only unregistered leftovers and keeps live, queued and registered orphans

## test/kernel/hold-read-pure.test.ts (1)

- hold read pure > readHolds reports a malformed and an unknown-slug hold without touching the mailbox

## test/kernel/integration-e2e.test.ts (1)

- cross-slice E2E — init, steer and three launches through S2/S3/S4 > merges, parks, continues with base, answers the steer and ends done

## test/kernel/intent-change.test.ts (1)

- intent-change steer > does not blame a task settle for an open intent turn's quoted source commit

## test/kernel/intent-source.test.ts (3)

- intent source steer > edits the repo file a pointer note names, commits it on the goal branch and leaves the note untouched
- intent source steer > keeps the pointer note out of the intent turn even when the agent edits it
- intent source steer > restores a half-edited repo intent and hands the steer to the architect

## test/kernel/interrupt-relaunch.test.ts (2)

- an operator abort commits the turn and ends its record > commits and keeps the outcome when the abort lands after the harness delivered its result
- an operator abort commits the turn and ends its record > commits the aborted turn's files; the relaunch finishes from the committed tree

## test/kernel/kept-advance-carries.test.ts (3)

- kept advance carries > carries kept work past checks when the first-turn advance moves nothing
- kept advance carries > carries kept work when the advance moves the branch to a new head
- kept advance carries > parks when the advanced kept tree already equals the head's

## test/kernel/landing-commit-template.test.ts (1)

- templated landing commit message > applies the template to a steward-resolved landing

## test/kernel/merge-conflict-steward.test.ts (1)

- steward base conflict > takes a base-conflict park at wave end and lands the resolution

## test/kernel/multirepo-backend-real-e2e.test.ts (3)

- nested workspace layout in repo-xml task trees > mirrors a nested primary beside a sibling, lands through a workspace-relative gate and attributes containment
- real backend end-to-end across git and repo-xml > drives every backend operation through kernel entry points for git
- real backend end-to-end across git and repo-xml > drives every backend operation through kernel entry points for repo-xml

## test/kernel/multirepo-landing.test.ts (1)

- multi-repo landing > advances every changed repo with one combined gate run and a journaled ref move each

## test/kernel/multirepo-sibling-sync.test.ts (2)

- multi-repo goal-head sync > merges each repo's goal advance into its own task worktree and names every repo
- multi-repo goal-head sync > reports a sibling conflict under its repo, commits a dirty sibling and still merges the others

## test/kernel/multirepo-steward-merge.test.ts (3)

- steward base-follow merge across repos > commits a dirty sibling before merging and names the conflict it lands in
- steward base-follow merge across repos > leaves primary dirty handling unchanged with merge-failed
- steward base-follow merge across repos > names a conflicting sibling repo and leaves its tree clean

## test/kernel/multirepo-tree-seam.test.ts (7)

- repo-xml continuation base fallback > applies the same fallback on the plain worktree path
- repo-xml continuation base fallback > records the base fallback once at creation
- repo-xml continuation base fallback > retries after a setup failure without the half-built tree
- repo-xml continuation base fallback > starts from the goal branch in every repo when the predecessor branch is missing everywhere
- repo-xml continuation base fallback > starts the repo without the predecessor branch from the goal branch and records the fallback
- repo-xml task tree seam > lists one task's tree, removes it keeping every branch, and remove is idempotent
- repo-xml task tree seam > starts a continuation at the base task's branch and merges the goal head

## test/kernel/multirepo-worktrees.test.ts (5)

- multi-repo task worktrees > creates one worktree per repo, sets up each, gates once in the combined parent and sweeps both
- multi-repo task worktrees > keeps one worktree and one gate run for a one-project manifest
- multi-repo task worktrees > recreates a repo-xml tree whose registration outlived its directory
- multi-repo task worktrees > sweeps a repo-xml tree only when its task is terminal and every repo is clean
- multi-repo task worktrees > sweeps every repo's tester and baseline scratch once the goal is over

## test/kernel/pin-gate.test.ts (3)

- factory run, the binary > exits non-zero before any goal write when its pin has no gate
- factory run, the binary > exits non-zero with the red gates when its pin is recorded red
- pin gate override, the binary > continues past the refusal and records the reason

## test/kernel/pm-ladder-baseline.test.ts (1)

- stall PM — zero-merge stall in the running iteration > runs one stall turn on exhaustion with 0 merges and a park; the continuation merges in the same iteration

## test/kernel/preflight-2.test.ts (1)

- pre-flight > refuses an effort level the model does not accept

## test/kernel/preflight-6.test.ts (1)

- pre-flight > keeps the base-gate scratch out of the swept tmp prefix

## test/kernel/preflight.test.ts (1)

- pre-flight > reports a renamed boundary alias missing from the run config

## test/kernel/prompt-addendum.test.ts (3)

- prompt addenda > rejects a flat orphan addendum in an overlay layer
- prompt addenda > rejects a flat overlay file and names its mirrored target
- prompt addenda > rejects a mirrored orphan addendum in an overlay layer

## test/kernel/prompts-env-notes.test.ts (1)

- task environment notes > renders each task's own notes in its implementer prompt, never the reviewer's

## test/kernel/reclaim.test.ts (2)

- reclaim at the terminal fact > keeps the tree while a turn of the task is open
- reclaim at the terminal fact > removes merged, finished and cancelled trees and keeps parked ones

## test/kernel/repro-e1.test.ts (3)

- E1: a second goal's recovery stays inside its own goal > an existing checkout at the old path keeps resolving, and no other repo adopts it
- E1: a second goal's recovery stays inside its own goal > goal B's launch leaves goal A's checkout and task worktree in the same repo alone
- E1: a second goal's recovery stays inside its own goal > two repos with one goal name and one configured worktreeRoot get their own checkout and lock

## test/kernel/resume-behaviour.test.ts (1)

- resume is normal dispatch — relaunch > reaps the dead launch, commits its tree and relaunches the same turn with work kept

## test/kernel/saga-boundary.test.ts (1)

- saga boundary at depth 2 > runs one subarchitect per epic, chains concerns upward, and leaves a done epic out of the middle iteration

## test/kernel/saga-checker-budget.test.ts (1)

- saga checker budget at depth 2 > stops an escalating epic checker at planCheckRounds and still runs the top

## test/kernel/saga-e2e.test.ts (1)

- two-epic saga from launch to done > runs a two-epic saga through a mid-iteration relaunch and one parked task to done

## test/kernel/saga-passes.test.ts (1)

- saga passes at the default depth 2 > records the saga passes in order across first, middle and done, consulting the chosen subset

## test/kernel/saga-steered.test.ts (1)

- saga steered consults > hosts first consults, steers the chosen subset, and holds back the rest

## test/kernel/schema-validation-archive.test.ts (4)

- schema validation of archived task originals > still yields a finding for a live task with a dangling selector
- schema validation of archived task originals > still yields a finding for a malformed archived task
- schema validation of archived task originals > suppresses design-selector findings for <goal>/archive/tasks without archive/plan.md
- schema validation of archived task originals > yields no dep finding for an archived task depending on a live task, but fails a live task with a dangling dep

## test/kernel/schema-validation-declared-outcome.test.ts (1)

- schema validation of a declared outcome path > fails an invalid declared outcome and names the file

## test/kernel/schema-validation.test.ts (11)

- schema validation > fails on a dependency cycle across task files
- schema validation > fails on a task file whose slug does not match its name
- schema validation > fails on an invalid class.yaml and names the file
- schema validation > fails on an invalid hold file and names it
- schema validation > fails on an invalid infra.yaml and names the file
- schema validation > fails on an invalid outcome and names the file
- schema validation > passes a fully valid repo tree
- schema validation > passes a task file that names a configured type
- schema validation > passes a valid infra.yaml the infra turn wrote
- schema validation: one check list > reports a task exactly as factory validate does
- tree under test > still validates tasks and outcomes from the artifact checkout

## test/kernel/seam-marker-reap.test.ts (3)

- seam reap rule — env marker identity > kills a setsid child that a TERM trap spawns and that leaves the worktree before the timeout reap (QA 00050)
- seam reap rule — env marker identity > reapSeam kills one seam's marked groups outside its cwd and spares another live seam's
- seam reap rule — env marker identity > spares an unmarked runProcess helper whose cwd is the same dir across a gate's reap

## test/kernel/seam-reap-gate.test.ts (3)

- seam reap at removal > reapGateProcesses still kills a tracked seam under the dir and spares other live tracked seams
- seam reap at removal > reapGateProcesses takes no stray sweep when no seam is tracked under the dir
- seam reap at removal > reaps a green gate's TERM-trap-spawned setsid child at seam end

## test/kernel/seam-reap.test.ts (10)

- seam reap rule > kills an aborted gate's whole tree including re-grouped descendants
- seam reap rule > kills a timed-out gate's whole tree including re-grouped descendants
- seam reap rule > reaps a backgrounded setsid child after a green gate exits
- seam reap rule > reaps a green gate's setsid child that ignores SIGTERM
- seam reap rule > releases before reaping on normal exit so lingering members and setsid descendants are not self-exempted
- seam reap rule — non-trapping leaders and concurrency > kills an aborted non-trapping gate's re-grouped descendant outside the worktree
- seam reap rule — non-trapping leaders and concurrency > kills a cancelled non-trapping gate's re-grouped descendant outside the worktree
- seam reap rule — non-trapping leaders and concurrency > kills a timed-out non-trapping gate's re-grouped descendant outside the worktree
- seam reap rule — non-trapping leaders and concurrency > never targets the factory's own process group in reapSeamStrays
- seam reap rule — non-trapping leaders and concurrency > spares a concurrent live tracked group and its setsid descendants across green and timed-out gates

## test/kernel/steer-holds-mailbox-2.test.ts (2)

- mid-run steer holds > answers a steer file named with spaces or a colon and deletes its hold
- mid-run steer holds > expires an unanswered steer whose id contains a quote

## test/kernel/store-backends-config.test.ts (2)

- artifact backend landing > lands a same-repo write over a moved goal branch head
- artifact backend landing > records a conflicting store commit, keeps it, and lands subsequent commits

## test/kernel/store-backends-landing.test.ts (2)

- KERNEL0 scenario over every artifact backend > same-repo landing > aborts a mid-batch conflict and replays per sha with the same report
- KERNEL0 scenario over every artifact backend > same-repo landing > keeps the first chunk landed when the second chunk's conflict aborts it

## test/kernel/store-backends-store-conflict.test.ts (1)

- KERNEL0 scenario over every artifact backend > same-repo landing > starts two consecutive launches when a store commit conflicts and keeps it for repair

## test/kernel/store-push-bounded.test.ts (4)

- git-repo push timeout and recovery > bounds a hanging git push and leaves the store usable
- git-repo push timeout and recovery > keeps the push timeout outside the checkout queue so local commits do not block on the network
- git-repo push timeout and recovery > retries a failed push at launch
- git-repo push timeout and recovery > retries a failed push on the next store write even when there is no new diff

## test/kernel/store.test.ts (1)

- createFolderStore > reads outcome.yaml when present and prefers it over end.yaml

## test/kernel/task-design.test.ts (1)

- design selectors > maps live and archive tasks directories to their goal directory

## test/kernel/tester-gate-concerns.test.ts (4)

- gate concern shape > deduplicates identical slow-gate failures across launches in steer mode and routes once on regression
- gate concern shape > keeps one concern id and names the second run's failing case in its steer
- gate concern shape > keeps the hold across the architect turn and lifts it when the gate runs green
- red slow gate raises a tester concern with no slow prompt > posts nothing when a gates-only tester is skipped at drain

## test/kernel/tester.test.ts (5)

- tester beside the iteration loop > leaves no gate process behind when the tester outlives the launch
- tester beside the iteration loop > reuses the slow gate verdict on an unchanged goal head across launches
- tester beside the iteration loop > runs a prompt-only slow tier as one tester turn with no gate run
- tester beside the iteration loop > starts no tester and runs no slow gate under mode off
- tester verdict reuse > re-runs a red slow gate on the next launch instead of reusing it

## test/kernel/turn-end-commit.test.ts (3)

- every turn end commits its worktree > a breaching turn commits its worktree files before the decider rejects it
- every turn end commits its worktree > a failed turn commits its files and leaves a clean tree
- every turn end commits its worktree > a timed-out turn commits once its orphan is reaped; the retry sees its files

## test/kernel/turn-map.test.ts (1)

- turn context map > isolates concurrent turns' maps from one another

## test/kernel/turn-outage-retry.test.ts (2)

- dispatch-side checker outage > an exhausted epic checker ends the wave as a resumable infra stop
- epic checker outage > waits, reruns the epic check, and uses its verdict

## test/kernel/turn-seam-reap.test.ts (6)

- turn seam reap > reaps a fake infra turn's stray
- turn seam reap > reaps a fake turn's detached sleep before settle, sparing a live seam
- turn seam reap > reaps a non-reaping harness's stray through the kernel backstop
- turn seam reap > kills an aborted acpx prompt's tree
- turn seam reap > reaps an acpx prompt's detached sleep, sparing a live seam
- turn seam reap > kills a timed-out acpx prompt's tree including outside descendants

## test/kernel/validate-cmd.test.ts (8)

- validate_cmd > accepts a PM amend the launch's raised parkAmends allows
- validate_cmd > renders architect with the build's validate command
- validate_cmd > renders digest with the build's validate command
- validate_cmd > renders front with the build's validate command
- validate_cmd > renders implementer with the build's validate command
- validate_cmd > renders pm with the build's validate command
- validate_cmd > renders reviewer with the build's validate command
- validate_cmd > resolves to the running build's bin/factory.ts, absolute

## test/kernel/worktree-registration.test.ts (5)

- stale worktree registrations > an add keeps a registration whose directory still exists
- stale worktree registrations > ensure prunes a stale registration at the target and recreates the tree
- stale worktree registrations > recovery prunes stale registrations unconditionally
- stale worktree registrations > recreates a wrong-branch goal checkout whose registration survives a failed remove
- stale worktree registrations > resetBaselineWorktree prunes a stale registration when the directory is missing

## test/reachability.test.ts (1)

- source reachability from bin/factory.ts > finds every source file outside the reachable set or an allowlist

## test/scripts/run-tests-cached-skip.test.ts (1)

- run-tests-cached with a CI/CD skip list > leaves the skipped file's cases out, passes the file-count check, and re-keys the cache when the skip set changes

## test/scripts/run-tests-cached.test.ts (8)

- run-tests-cached > fails a suite whose JUnit report covers fewer files than its manifest
- run-tests-cached > keys different suites apart through inputs alone, with no env discrimination
- run-tests-cached > lets two exports write one hash concurrently and leaves one readable entry
- run-tests-cached > misses after an edit to a test helper no suite imports
- run-tests-cached > never caches a red run and still delivers its report
- run-tests-cached > replays an unchanged suite from the cache on another export and records hit and miss conditions
- run-tests-cached > replays only its own suite's log on a cache hit
- run-tests-cached > takes no host test slot for a cache hit but takes one for a miss

## test/scripts/shell-lint.test.ts (1)

- shellLintProblems > checks tracked .sh files in a git repo and ignores untracked ones

## Added after run 49432726097 (flaky on Windows runners)

These passed on Windows in run 49421565657 but failed under load in
49432726097 (process-tree/timing flakes); disabled pending full
compatibility so the leg can go required-green.

- test/harness/acpx-liveness.test.ts — acpx prompt child liveness > reaps a lingering child in its prompt group instead of keeping it live
- test/kernel/advisory-merge-checks.test.ts — advisory merge gates > lands an advisory task whose merge gates run on a moved head
- test/kernel/boundary-serialize.test.ts — boundary turns hold the merge lock > holds a steer-PM turn until the merge releases the integration checkout
- test/kernel/seam-reap.test.ts — seam reap rule > kills an aborted gate's whole tree including re-grouped descendants
- test/kernel/seam-reap.test.ts — seam reap rule — non-trapping leaders and concurrency > kills an aborted non-trapping gate's re-grouped descendant outside the worktree
- test/kernel/gate-processes.test.ts — gate process tree lifecycle > kills a detached child group that ignores SIGTERM when the gate times out
- test/kernel/turn-failures.test.ts — turn failures — outcome, crash and wall-clock handling > times out after the bound and commits the orphan's pre-bound writes

## Added after run 49442493071 (flaky on Windows runners)

Passed on Windows in run 49421565657, failed under load in 49442493071.

- test/cli/shakedown.test.ts — shakedown shell faces > forwards arguments from make-repo.sh and run.sh to the TypeScript commands
- test/kernel/cicd-unblock-all-kinds.test.ts — CI/CD unblock turn: failing and slow scenarios > a slow-test scenario skips only files exceeding the suite bound, opens one repair, and its merge empties the skip
- test/kernel/dev-cicd-concern-dispatch.test.ts — dev CI/CD concern architect and failure dispatch > defers a failing concern as advisory when neither devPipeline nor a tests gate exists: architect consulted, launch not infra-stopped, development dispatched (kind=failing only)
- test/kernel/harness-exit-lifecycle.test.ts — harness exit lifecycle > an acpx prompt result that never exits is killed within grace and still done
- test/kernel/seam-reap.test.ts — seam reap rule > reaps a backgrounded setsid child after a green gate exits

## Added after run 49451716841 (flaky on Windows runners)

- test/cli/shakedown.test.ts — runShakedown > runs init, run, status against the pin, preserves run exit code and tolerates status failure
- test/kernel/dispatch.test.ts — dispatch admission > runs disjoint areas concurrently even when their diffs touch the same file
- test/kernel/dispatch.test.ts — dispatch admission > runs overlapping scopes concurrently when no dep orders them
- test/kernel/dispatch.test.ts — dispatch admission > throttles one subscription even when the overall limit allows more
- test/kernel/steer-inject-pm.test.ts — steer injected into a running PM > queues a steer for the next PM turn when the harness cannot inject

## Added 2026-12-15 local Windows measurement (quarantine)

Local Windows measurement on 2026-12-15 quarantined whole files in
`config/test-quarantine.json` (228 file entries) because host spawn
latency/timeouts made the tests too slow or unreliable to run there.

- Newly added: `test/kernel/base-red-signatures-inherited-red.test.ts`
- Re-enabled after the merged darwin contract fix (39 pass):
  `test/core/os-darwin-probe.test.ts` and
  `test/scripts/run-tests-slot-probes.test.ts`

## Added after run 49680894335 (frozen-head stabilization)

- test/kernel/gate-findings.test.ts — a gate with no report > adjudicates a shell-only gate fixture by exit code and log, plus optional regexes (Windows follow-up: gate output paths print in MSYS /tmp form while recorded roots are C:\... paths, so root normalisation misses and inherited reds read as new)
- test/kernel/promote-task.test.ts — promote barrier > drains the wave at a ready promote task and stops for the operator (Windows follow-up: kernel exception during beta's wave action adjudicates to infra instead of the promote stop)

## Linux-bwrap-disabled tests

- test/kernel/integration-e2e.test.ts — cross-slice E2E — init, steer and three launches through S2/S3/S4 > merges, parks, continues with base, answers the steer and ends done (under bwrap the iteration-2 turn count reads 12 not 13; disabled only when bwrap is present on Linux, still runs on nobwrap/macOS/Windows legs)
