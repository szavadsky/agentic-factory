# Task flow

## What comes out

- [[TaskFlowEndings]] A task flow ends in one of three ways, with a structured outcome: what was achieved, remarkables, concerns (see RemarkablesCalibration).
    - **Integrate**: a commit that is ready. The kernel merges it. Concerns may come with it; they go up the funnel and do not hold the merge. Only here can there be an upscope: the delivered part merges, the rest becomes a follow-up (see TaskContract).
    - **No commit**, and a note that says why:
        - already done, with the evidence ("commit abc123 raised the limits, the check passes"), or a simple upscope found not valid (see DismissalOfTrivialUpscope). This is not a concern: the task is closed and its dependents start;
        - blocked (what is missing) or moot (why the task no longer makes sense). This is a concern.
    - **Do not integrate**: a commit, and a concern that says what is wrong with it and what would help. The branch is kept (see AgenticParkAndKeptBranches).
    - The implementer may say "no commit" or "do not integrate" at any time.
        - "Already done" and "moot" end the flow at once; no other agent confirms them. The tech lead compares the plan with the repo at the end of the iteration and finds a wrong "already done".
        - "Blocked" and "do not integrate" go to the reviewer, past QA. If he agrees, the flow ends; if not, and his bound allows it, it is a change request to the implementer (see ReviewBoundsAndLaunchAccounting). Without a reviewer in the flow they end it at once.
        - Of his own, the reviewer says "do not integrate" only on his last call.
    - Tasks that depend on a blocked, moot or not integrated one wait until it is decided (see ConcernUrgency).
    - A turn that changes nothing and does not say why is asked again (see DeliveryReminderEnforcement). Infrastructure trouble is not an ending (see InfraRetry).
    - For a spike the finding takes the place of the commit, and nothing is merged by default (see SpikeVsDevTaskContract).

## The flow

- [[TaskFlowIsConfig]] A task flow is config only: one or more agents in order. The kernel knows no agent, step or flow of it by name (see AgentGroups). The simplest flow is one agent, which has all the duties below and decides itself how the task ends.
    - A step says in config: prompt, alias, output schema, git access, how often it may ask for changes and who gets them, escalation.
    - Git access is read-write or read-only. What a read-only agent leaves in the worktree is dropped and never becomes part of the task's commit, e.g. the scratch copies of a reviewer. It may still run commands and write scratch files. This is cleanup, not a check: no violation, no extra turn.
    - Switching an agent on or off is the whole configuration, as in the architect flow (see ArchitectureRoleAllocation). Where a separate agent has taken a duty, the prompts of the others say so in one line: "QA has already run and extended the tests, see {file}".
- [[DefaultTaskFlow]] The exemplary flow, and the default in config for code-touching development: implementer → QA → reviewer. A trivial task has only the implementer.
    - **Implementer**, read-write: must deliver the task plus a working test.
    - **QA**, read-write: accepts the work agentically — the spec is fulfilled and the work is tested well — and owns the tests.
        - It does the work instead of asking for it: it adds, rewrites, reorganizes, optimizes, merges and removes tests, to a large extent where needed (see TestsEarnTheirPlace). A missing, weak, slow or flaky test in the scope of the task is fixed in the same turn; it is neither a change request nor a concern (for failures the task did not cause see FlakyGateFailure). In the product it changes what testing and understanding need: dependency injection, docs, a small omission (a changelog line, a stray file). Only wrong behavior goes back to the implementer, with a failing test or the steps that show it; he may push back.
        - It judges whether the implementation is correct from the interface/plan/grey-box testing perspective: no regressions, interfaces as in the plan, automated and smoke tests where logical coverage requires them, within the task's scope.
        - It gets the gate results and logs and judges a red gate: broken by the task goes back to the configured repair step; not ours becomes a concern, and the flow goes on (see CiCdFailureAdjudication). After its own changes the gates run again.
        - It tries the product by hand, end to end, as a user would, where the task changes something a user can see or run — unless the flow has a user tester.
        - Prompt only, no kernel enforcement. Changing tests and scripts is normal during development; that is why QA is a separate agent.
    - **User tester**, read-only, optional: uses the product as a user would (browser, CLI, computer use) and reports what does not work. It takes this duty over from QA.
    - **Reviewer**, read-only: verifies correctness and adherence to the plan (or to noted concerns), decides which concerns raised so far are material, summarizes the job done and decides how the task ends.
        - It judges the result in its surroundings, not only the diff: the actual users of every contract, state or rule the change touches, siblings that follow the same rule, and tasks that wait for it (see TaskInContext). It also looks for lean code: a simpler existing alternative, a helper that two places now need, code that can go. A finding names its consequence; a future nobody has planned is none.
        - It assumes the tests are run and work. With QA in the flow it runs no tests and no gates; it reads the code, the tests and QA's results. A small experiment of its own, to prove a defect it suspects, is fine.
        - It answers: approve; approve subject to a minor follow-up; or changes. A minor follow-up (e.g. a missing changelog line, a misleading name) is done by the implementer, the gates run, and it merges with no second look. It asks for changes only when the work has to be looked at again.
    - **Review checker**, read-only, off by default (see ReviewAdjudicationAgent).
    - Without QA the implementer owns the tests and tries the product by hand, and the reviewer may run tests and judges a red gate. Without a reviewer the last agent of the flow filters the concerns and decides how the task ends; a stuck flow goes to the step that the config names.
    - Review round-trip: review → findings → implementer (change and/or reply, both in the outcome schema) → review. A round that only replies, with no code change, is valid, not a fault.
    - Self-improvement samples what QA catches that the gates and the reviewer miss, and how often the implementer refuses a finding; the default flow keeps the QA step on that evidence.
- [[ReviewerContextAndPromptReuse]] The reviewer's context differs from developer/QA: tailored to the focus of the review — not the implementer's edits, not its reasoning about what to edit. The reviewer's prompt is mostly the author's prompt, included whole through the templating engine, so the common part is the same text — the same assignment, bounds and standard — plus the review focus and verdict. This holds for every reviewer, the second opinion included.
- [[ReviewAdjudicationAgent]] Review is not gospel: the Anthropic ship review process and other review studies report that more than half of review findings are not useful. A finding deserves a change only when it is real and material and the change is a net gain. Who checks that is chosen by config per flow and task type:
    - Push-back, the default: the implementer. Its prompt says plainly that refusing is expected: it applies what is a net gain and in scope and refuses the rest with the reason, a minor follow-up included. A refused finding is dismissed when the reviewer agrees on the next turn.
    - Review checker, optional: a separate agent with fresh context that tries to refute each finding. It keeps, merges or drops them and writes one outcome in the same role schema; the implementer gets only what is left, and does it. With several reviews in one flow it gets them all. The kernel skips it when no review reports findings; otherwise the kernel acts only on its outcome, and when nothing is left the task proceeds. The flow config says whether what is left starts another round, counted against the implementer's bound.
    - Cost: the checker adds a step and its context; choose it per flow where review quality is worth the tokens.
- [[ReviewBoundsAndLaunchAccounting]] Change-request bounds are per agent, in config: every agent in a config-defined flow that can request changes has its own maximum. Task review defaults to three rounds — the reviewer may request changes on the first two (its bound is 2); the third is the last call, with a different prompt: integrate when the work is net positive, with a minor follow-up and concerns recorded if need be, or do not integrate. Before the last call a "no" is a change request like any other, counted against the same bound — no separate reject counter. An approval with a minor follow-up is not a change request.
    - Review retries are configurable, with follow-up options: same agent on compacted context, a different model, or de novo.
    - Counting: the kernel keeps, idempotently, a count of each agent's launches in the flow, and keeps three kinds apart — technical glitches (e.g. a fallback), bona fide change requests and bona fide failures.

## Default and configured task flows

- [[MenuOfConfiguredTaskFlows]] Each configured task or spike flow has a short "use when" description. The prompts of agents that emit or review tasks have a table of slugs and descriptions, assembled from config by the prompt template system.
- [[DefaultFlowsConfigured]] The shipped config has at least these flows, and may have others:
    - normal task, with and without computer use (see DefaultTaskFlow);
    - trivial task: the implementer only;
    - documentation only;
    - complex task: rarely used, for complex debugging, a non-trivial API definition, etc. (see TaskEscalationAlias);
    - research spike;
    - analysis, with a reviewer: checks the implementation — code review, opportunities to debloat, tests, design, usability, analysis of implementation options.

## The task

- [[TaskContract]] A task is a seasoned engineer: it achieves its goal within the solution space the architect set, addresses the concerns reasonable within its scope (those attached to it and small defects in the code it changes), unblocks itself where it can, and reports what it did; larger or out-of-area items go up as concerns. Reviewers judge the goal; they do not narrow the scope artificially.
    - Done-when fits the task: prescriptive where a boundary must hold (an interface, a contract, an observable behavior); broad where the work is optimization or exploration — there done is the goal pursued, what was tried, and what limits further gain (e.g. "reduce suite time in XYZ as far as it goes; report what limits it", not "≥40s faster"). A done-when that does not follow from its task is corrected below the architect while the goal stands.
    - Upscope is not a park: what the task delivered within its scope merges like any task (gates and review as usual), and the rest becomes a follow-up with a quick decision (see ConcernsFunnel, FollowUpReview). When nothing mergeable was delivered it is no upscope: the ending is "do not integrate", and the follow-up continues from the kept branch.
- [[TaskInContext]] A task says why it exists and how it fits, so that a competent implementer can choose the solution that serves the whole: what the user or the next task gets from it, what it builds on, who builds on it, what runs beside it.
    - It names its sources, the relevant lines of the plan and the concerns it came out of, and adds a sentence or two where they do not say why. The kernel puts their text into the task when it is created, so a later edit of the plan neither breaks nor silently changes it.
    - What the task graph knows (what it builds on, who waits for it, what runs beside it) is added afresh for each turn. QA and the reviewer get the same.
    - It is a prompt (see PromptForModern): a few lines, no steps, no history, not the plan. A task agent stays focused on its task.
- [[SpikeVsDevTaskContract]] Task types, their agents and prompts come from config, never from the kernel; the kernel knows only spike (no code change expected) vs development. Examples:
    - spike: fact-finding — figure something out (universal, or split into library / codebase / web research / computer-use test / specialized review); PoC;
    - development: normal dev; documentation only; dev with computer use (a separate task type, e.g. for a dashboard: a user tester in the flow tests the integration).
    - Schemas are the demarcation between tasks and kernel code: a task type names which kernel schema its output follows (see KernelSchemas); it never supplies its own.
- [[AgenticParkAndKeptBranches]] Not integrating (park) is an agentic decision — never a kernel turn counter or a total-turn limit (e.g. 8). A mechanical signal — gates that stay red, red base, round limit, failed turn, unreadable outcome — means something is wrong, not a park: the kernel first gives it to the agent that can fix it, and when that does not help, the step that the config names for a stuck flow decides how the task ends.
    - The branch is kept, and the DAG continues until all unblocked items are done (the PM calls what is blocked/unblocked).
    - What becomes of the task is decided by whoever settles the concern, within its scope of ownership: the PM and the tech lead ensure the plan progresses, the architect that the project does. Normally the task is amended (same slug), or cancelled, replaced or split (new slugs). Or the decision is "integrate as it is": the kernel brings the branch up to date, runs the gates and merges it at once, with no new task. No kept branch lands by itself.
- [[PreTurnBranchSync]] Before any check or agentic turn on a task branch the kernel merges the current feature branch into it. A task that needs integration and is approved goes to CI and landing at once (see StewardMergeLadder). A kept branch waits for an explicit decision.
    - A conflict or a red gate after retry goes at once to the step named in config, on an extra turn outside the flow's change-request bounds. Config chooses the two targets independently; they may be the same. The shipped config and prompts support the task author or a dedicated light agent such as a steward.
- [[ModelDiversityRotation]] When several suitable models are available (there are many at task and mechanical level), different steps of the same flow are assigned to different models — config-driven, with aliases in the factory config. E.g. task implementer: switch model on retry, especially inside one multi-model harness that can reuse the compacted transcript.
- [[TaskEscalationAlias]] Escalation to an expensive implementer-tier model (Sonnet/Terra class) has two routes. The first is the architect's advance flag: when planning, he marks a task complex, which selects the complex task flow (see DefaultFlowsConfigured) with a stronger alias set in config. Complex is not large — a large scope is divided into several tasks, never escalated as one. The second is a deterministic kernel escalation when a task goes wrong. The architect may also call it on review, and the tech lead for a task that has not started, on evidence from the run; routine work he gives a lighter type or tier (see ExecutionReview). Minimize its use.
    - Per-agent escalation is config: any agent in a flow — implementer, QA, reviewer, review checker — may name a threshold (after N launches of that agent in the flow, the same count used by ReviewBoundsAndLaunchAccounting) and an escalation alias for its following turns. Escalation is an alias mapped to a stronger model in the local config, not a separate tier.
