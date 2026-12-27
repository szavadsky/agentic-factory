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
    goal -- "stopped at a boundary: relaunch" --> checker
    ingest --> cls{"triage class"}
    cls -- trivial --> trivial["front implements in the same session"] --> done(["done"])
    cls -- task --> task[["task flow"]] -- "in scope" --> merge1["merge"] --> done
    task -- "out of scope: upscope" --> arch
    cls -- bigger --> arch[["architect flow"]]
    arch -- "closing report: delivered, or partially delivered and blocked" --> stop(["stop: closing report and remarkables to the operator"])
    arch -- plan --> pm["PM: plan to task files, DAG, dispatch sets; saga: active subarchitects, then a PM per epic plan"]
    pm --> waves["waves: task flows in worktrees within the DAG and semaphores; CI/CD repair first, then started flows; concerns funnel up"]
    waves --> merge["the kernel merges each task as it passes, one at a time"]
    merge --> wend{"wave end: conflict or red goal branch?"}
    wend -- yes --> steward["steward: merge, resolve, run CI/CD, fix the obvious; unmerged tasks are relaunched to port"]
    wend -- no --> left{"dispatchable work left?"}
    steward --> left
    steward -- "unresolvable" --> drainc
    left -- yes --> waves
    left -- no --> parks["PM decides parks and blocking concerns"]
    parks --> checker{"plan checker"}
    checker -- "natural iteration end only: follow-up tasks, up to N rounds" --> waves
    checker -- "next iteration" --> boundary["boundary: complete and green kept branches land"] --> arch
    drainc["drain: dispatch stops, goal-wide or one epic (ParallelArchitectFlows); in-flight work finishes"] -- "forced consult: checker status only" --> checker
    steer[/"steer in the mailbox"/] --> triage["PM triage; before the first plan, a steer goes to the architect turn"]
    triage -- "task, spike, redo" --> waves
    triage -- "intent change" --> intentag["intent agent carries the edit into the intent; PM marks mooted tasks"] --> waves
    triage -- "needs an architecture decision, or at: boundary" --> held["held for the next consult"] -.-> boundary
    triage -- "urgent, or no pending task keeps value" --> drainc
    cicd[/"CI/CD red, slow or flaky on the goal branch"/] --> cicdfix["top priority: unblock turn disables problem tests; one repair task restores coverage; dev dispatch blocked only when gating, spikes still go"]
    cicdfix -- "fixed or worked around" --> waves
    cicdfix -- "cannot close: escalate" --> cfunnel["concerns funnel: the PM, then the plan checker, resolve what they can"]
    cfunnel -- "resolved: tasks" --> waves
    cfunnel -- "escalated to the architect, gating" --> drainc
    cfunnel -- "escalated to the architect, not gating" --> held
    infra[/"infra failure"/] --> ret["kernel retries first: same leg, then next leg, growing pauses (InfraRetry)"] --> infraag{"same fault 3x: infra agent: infra or really red?"}
    infraag -- "cause fixed, handling prescribed, or really red" --> waves
    infraag -- "escalate" --> drainc
    infraag -- "stop altogether" --> stop
    bound[/"launch bound or stop file"/] --> drainb["drain: no new dispatch; in-flight work finishes within its own bound"] --> stop
```
```mermaid
flowchart LR
    reason{"launch reason: initial, upscope, iteration done, forced consult, relaunch"} --> prep["context prep, cheap: pack preparer or previous-run assessor"]
    prep --> sr["code reviewer and delivery reviewer, wherever code or product exists; when switched off, the architect does it himself"]
    sr --> up["saga, after the first iteration: subarchitects report bottom-up"]
    up --> arch["architect: evaluate the repo against the intent, debt included; design and tradeoffs; plan the road to completion, or write the closing report"]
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
    type -- development --> sync["before every turn or check: merge the goal branch into the task branch; fallout is an extra turn for the same dev, outside the bounds"]
    sync --> dev["implementer: the task plus a working test; escalation alias when the task goes wrong"]
    dev --> commit["mechanical commit after every agent, before any check; gates run once per tree"]
    commit --> gate{"gates"}
    gate -- "red: adjudicated agentically" --> gadj["broken by the task: trivial fix in place; pre-existing: noted as a concern"] --> qa
    gate -- "timeout or cannot start" --> rerun["rerun alone, holding every slot"] --> infraag["infra agent"]
    gate -- green --> qa["QA: spec fulfilled and well tested; owns the tests; gets the gate result and log"]
    qa -- "changes requested" --> dev
    qa --> rev["reviewer, optional in a flow: fresh context, the author's prompt plus the review focus; correctness, plan adherence; filters concerns"]
    rev -- "no findings" --> merge["kernel merge into the goal branch, one at a time"]
    rev -- "findings, concern mode: one change request, rounds 1-2" --> dev
    rev -- "findings, validate-review: merge several reviews" --> radj["review adjudication: same outcome schema; keeps, merges or discards findings; skipped when no review reports any"]
    radj -- "findings stand: one change request, rounds 1-2" --> dev
    radj -- "no finding stands" --> merge
    rev -- "round 3, last call" --> last{"ship with concerns or park?"}
    radj -- "round 3, last call" --> last
    esc[/"escalation (config): any agent after N launches"/] -.-> dev
    esc -.-> rev
    esc -.-> radj
    last -- ship --> merge
    last -- park --> park["park: the branch is kept; concerns funnel up; complete and green lands at the next boundary"]
    signal[/"mechanical signal: empty diff, red base, round limit, failed turn"/] --> decider["decider with structured output, e.g. the reviewer session reused"]
    decider -- "fix, beyond the output if needed" --> dev
    decider -- "park with concerns" --> park
    glitch[/"no usage and no output, quota, outage"/] --> route["kernel routing: retry or fail over (a glitch spends no reminder), alternate model, fallback in the same worktree, or postpone"] --> dev
    merge -- "conflict or red goal branch" --> steward["steward at wave end; unmerged tasks are relaunched to port"]
```
- [[LaunchBoundsAndDrain]] A launch stops on: goal done | blocked on user | a launch bound — top-architect iterations, plan checker rounds, time, budget or subscription use | infra, only when nothing can run and the launch was asked to stop on it (default: wait and retry, subject to the configurable infra-wait limit) | the stop file.
    - Launch bounds are launch arguments, with defaults in the local config. Optional per-iteration limits ($, subscription use, time) exist too.
    - When a bound is hit: drain — no new dispatch; in-flight work finishes within its own bound.
    - Graceful stop: once the stop file is created, no more agentic launches.
    - Wait and retry covers every agent turn — orchestration (plan checker, PM, reviewers, pack preparer, intent agent, steward) as much as task turns; a step that did not run is never recorded as done. Retries follow InfraRetry. A launch that ends on infra is resumable.
    - Both modes are supported: one iteration per launch with a human looking at each, or several iterations unattended (e.g. overnight).
- [[DagWaveDispatchPriority]] The architect and PM define which tasks can run in parallel (the DAG); dispatch is parallel within it, subject to ConfigSemaphores. Task branches are always cut from the tip of the goal branch. Started tasks/epics are prioritized to completion before others start, notwithstanding parallel execution where the DAG allows: the rest start from the already integrated branch, avoiding unnecessary conflicts and too many trees.
