# Overall flow

### Overall flow

- [[ctxOnly:OverallFlowDiagram]] Idempotent state is stored so the run can restart at any time. Steers, CI/CD problems, infra failures and launch bounds enter from the side; every architect consult happens at a boundary. The architect flow and the default task flow are drawn separately below.
```mermaid
flowchart TD
    launch(["launch"]) --> preflight["pre-flight: config schemas and consistency, alias and harness probes"]
    preflight --> recover["recover: clean up merged and cancelled worktrees; relaunch agents stopped mid-flight with the resumed/resumed-denovo template and launch-folder reference; PM repairs unreadable artifacts"]
    recover --> goal{"goal state"}
    goal -- new --> ingest["ingestion flow: goal branch and worktree, front triage and context pack, infra commands, scouts and slug annotation (bigger), extra steps"]
    goal -- "stopped mid-iteration (interrupt, launch bound, stop file): resume, no architect" --> waves
    goal -- "stopped at a boundary: relaunch" --> plancheck
    ingest --> cls{"triage class"}
    cls -- trivial --> trivial["front implements in the same session"] --> done(["done"])
    cls -- task --> task[["task flow"]] -- integrate --> merge1["CI on the up-to-date candidate; land when ready"] --> done
    task -- "already done" --> done
    task -- "upscope, blocked, moot or do not integrate" --> arch
    cls -- bigger --> arch[["architect flow"]]
    arch -- "closing report: delivered, or partially delivered and blocked" --> stop(["stop: closing report and remarkables to the operator"])
    arch -- "plan: direction and execution outline" --> pm["PM: plan to task files, DAG, dispatch sets, nothing technical added; saga: active subarchitects, then a PM per epic plan"]
    pm --> waves["waves: task flows in worktrees within the DAG and semaphores; CI/CD repair first, then started flows; concerns funnel up"]
    waves --> merge["approved tasks needing integration: CI on the up-to-date candidate at once; reuse matching results; land as ready, one at a time"]
    merge --> left{"dispatchable work left?"}
    waves -- "events add up to the threshold, something blocks, or nothing else can start" --> review["tech lead: execution review of what landed and failed, with its remarkables and concerns; approves work within the design; alters, adds and holds unstarted tasks"]
    review --> waves
    review -- "questions for the architect, once dispatch runs dry: brief consult, or full when the plan is in question" --> boundary
    merge -- "red goal branch" --> cicdfix
    left -- yes --> waves
    left -- no --> parks["PM decides parks and blocking concerns"]
    parks --> plancheck{"plan check by the tech lead"}
    plancheck -- "natural iteration end only: follow-up tasks, up to N rounds" --> waves
    plancheck -- "next iteration" --> boundary["boundary"] --> arch
    drainc["drain: dispatch stops; in-flight work finishes"] -- "forced consult: his status only" --> plancheck
    steer[/"steer in the mailbox"/] --> triage["PM triage; before the first plan, a steer goes to the architect turn"]
    triage -- "task, spike, redo" --> waves
    triage -- "intent change" --> intentag["intent agent carries the edit into the intent; PM marks mooted tasks"] --> waves
    triage -- "needs an architecture decision, or at: boundary" --> held["held for the next consult"] -.-> boundary
    triage -- "urgent, or no pending task keeps value" --> drainc
    cicd[/"CI/CD red, slow or flaky on the goal branch"/] --> cicdfix["configured CI/CD pipeline at once: developer or steward; top priority, one repair task; dev dispatch blocked only when gating, spikes still go"]
    cicdfix -- "fixed or worked around" --> waves
    cicdfix -- "cannot close: escalate" --> cfunnel["concerns funnel: the PM settles what needs no technical judgement"]
    waves -- "concerns and follow-up tasks" --> cfunnel
    cfunnel -- "resolved: tasks" --> waves
    cfunnel -- "gating CI/CD or merge problem that nobody below the architect can close" --> drainc
    cfunnel -- "needs technical judgement" --> review
    infra[/"infra failure"/] --> ret["kernel retries first: same leg, then next leg, growing pauses (InfraRetry)"] --> infraag{"same fault 3x: infra agent: infra or really red?"}
    infra -- "stops all work and only the owner can fix it" --> stop
    infraag -- "cause fixed, handling prescribed, or really red" --> waves
    infraag -- "escalate" --> drainc
    infraag -- "stop altogether" --> stop
    bound[/"launch bound or stop file"/] --> drainb["drain: no new dispatch; in-flight work finishes within its own bound"] --> stop
```
```mermaid
flowchart LR
    reason{"launch reason: initial, upscope, iteration done, the tech lead's call, forced consult, relaunch"} --> prep["context prep, cheap: pack preparer or previous-run assessor"]
    reason -- "brief consult" --> brief["architect, in his compacted session: settles the tech lead's questions in the plan"] --> pm
    prep --> sr["code reviewer and delivery reviewer, wherever code or product exists; when switched off, the architect does it himself"]
    sr --> up["saga, after the first iteration: subarchitects report bottom-up"]
    up --> arch["architect: evaluate the repo against the intent, debt included; design and tradeoffs; direction and execution outline to completion, or the closing report"]
    arch --> rev["second opinion, optional: fresh context, in writing, one pass"]
    rev --> ret["architect considers it and improves the plan or the report"]
    ret -- "closing report" --> stop(["stop"])
    ret -- plan --> pm["PM takes tasks, dependencies and subarchitects out of the plan"]
    pm --> down["saga: active subarchitects plan their epics, same flow"]
    down --> epm(["PM per epic plan derives tasks"])
```
```mermaid
flowchart TD
    dispatch(["dispatch: highest priority first, within the DAG and semaphores"]) --> type{"task type"}
    type -- spike --> spike["spike flow from config: findings, optional PoC; not merged by default"] --> report(["report to the owner; concerns funnel up"])
    type -- development --> sync["before every turn or check: merge the goal branch into the task branch"]
    sync -- "conflict" --> resolve
    sync --> dev["implementer: knows why the task exists and where it fits; delivers it plus a working test; escalation alias when the task goes wrong"]
    dev -- "no commit: already done, or a trivial upscope dismissed" --> closed(["closed; dependents start"])
    dev -- "no commit: moot" --> funnel
    dev -- "no commit: blocked, or do not integrate" --> confirm{"reviewer, when the flow has one: agrees?"}
    confirm -- "blocked: yes, or no reviewer" --> funnel
    confirm -- "do not integrate: yes, or no reviewer" --> kept
    confirm -- "no: change request" --> dev
    dev -- "work done" --> commit["mechanical commit after every read-write agent, before any check; what a read-only agent leaves is dropped; gates run once per tree"]
    commit --> gate{"gates"}
    gate -- "timeout, cannot start or killed by host" --> rerun{"retry alone, holding every slot"}
    rerun -- "passes: host load, note only" --> resume
    rerun -- "same host failure" --> infraag["infra agent"]
    infraag -- "really red" --> repair
    infraag -- "infra fixed" --> gate
    gate -- "green" --> resume{"continue at the interrupted step"}
    resume -- "before implementation" --> dev
    resume -- "before testing" --> user["user tester, optional, read-only: uses the product as a user would"]
    resume -- "before review" --> rev
    resume -- "approved integration" --> merge
    gate -- "failure" --> retry{"retry"}
    retry -- "passes: possible flake" --> judge
    retry -- "red" --> repair["configured gate repair step at once, outside change-request bounds"]
    repair -- "fixed" --> commit
    repair -- "stays red or not ours" --> judge["with the log to QA, or the last agent without QA"]
    judge -- "broken by task" --> repair
    judge -- "confirmed flaky or pre-existing: urgent non-blocking concern" --> resume
    user --> qa["QA, read-write: spec fulfilled and well tested; adds, rewrites, merges and removes tests itself; tries the product by hand when there is no user tester"]
    qa -- "only wrong behavior of the product, with what shows it" --> dev
    qa -- "accepted; a red gate that is not ours is noted as a concern" --> rev["reviewer, optional, read-only, fresh context: the result in its surroundings, i.e. correctness, plan, who uses it now and next, lean code; reads QA's report, runs no tests; filters concerns"]
    rev -- approve --> merge["approved for integration: sync and CI at once, reuse matching results; land when ready, one at a time"]
    rev -- "approve, minor follow-up" --> minor["implementer does it; gates; no second look"] --> merge
    rev -- "changes, rounds 1-2" --> check{"review checker in the flow?"}
    check -- "no, the default: the implementer refuses what is not a net gain" --> dev
    check -- "yes: it keeps, merges or drops; findings left" --> dev
    check -- "yes: nothing left" --> merge
    rev -- "round 3, last call: do not integrate" --> kept["branch kept until an explicit decision"]
    kept --> funnel["concern up the funnel: quick decision, dependents wait"]
    funnel -- "amend, replace or split" --> dispatch
    funnel -- "integrate as it is: sync, gates" --> merge
    funnel -- cancel --> cancelled(["cancelled"])
    esc[/"escalation (config): any agent after N launches"/] -.-> dev
    esc -.-> qa
    esc -.-> rev
    signal[/"mechanical signal: gates stay red, round limit, failed turn, unreadable outcome"/] --> fixer["the agent that can fix it; if that does not help, the step that the config names for a stuck flow decides how the task ends"]
    fixer -- fixed --> commit
    fixer -- "do not integrate" --> kept
    glitch[/"no usage and no output, quota, outage"/] --> route["kernel routing: retry or fail over (a glitch spends no reminder), alternate model, fallback in the same worktree, or postpone"] --> dev
    merge -- "conflict" --> resolve["configured conflict step at once, outside change-request bounds"] -- "resolved" --> commit
    merge -- "candidate needs a gate run" --> gate
    resolve -- "unresolved" --> stuck["configured step for a stuck flow decides"]
    repair -- "flow stuck" --> stuck
    merge -- "red goal branch" --> cicdfix["configured CI/CD pipeline at once; no separate steward turn"]
```
- [[LaunchBoundsAndDrain]] A launch stops on: goal done | blocked on user | a launch bound — top-architect iterations, plan check rounds, time, budget or subscription use | infra: at once when it stops all work and only the owner can fix it (see InfraRetry), otherwise only when nothing can run and the launch was asked to stop on it (default: wait and retry, subject to the configurable infra-wait limit) | the stop file.
    - Launch bounds are launch arguments, with defaults in the local config. Optional per-iteration limits ($, subscription use, time) exist too.
    - When a bound is hit: drain — no new dispatch; in-flight work finishes within its own bound.
    - Graceful stop: once the stop file is created, no more agentic launches.
    - Wait and retry covers every agent turn — orchestration (tech lead, PM, reviewers, pack preparer, intent agent, steward) as much as task turns; a step that did not run is never recorded as done. Retries follow InfraRetry. A launch that ends on infra is resumable.
    - Both modes are supported: one iteration per launch with a human looking at each, or several iterations unattended (e.g. overnight).
- [[DagWaveDispatchPriority]] The architect and PM define which tasks can run in parallel (the DAG); dispatch is parallel within it, subject to ConfigSemaphores. Task branches are always cut from the tip of the goal branch. Started tasks/epics are prioritized to completion before others start, notwithstanding parallel execution where the DAG allows: the rest start from the already integrated branch, avoiding unnecessary conflicts and too many trees.
