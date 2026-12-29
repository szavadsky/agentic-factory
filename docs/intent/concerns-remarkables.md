# Concerns and remarkables

### Two lists

- [[RemarkablesCalibration]] Next to what was achieved, every outcome has two separate lists:
    - **Remarkables**: what the next stage should know because it differs from the plan or adds to it. Nobody has to decide anything. E.g. "tests now run with at most 6 workers"; "the plan proposed a JSON file, I used SQLite; nothing else builds on it".
    - **Concerns**: somebody above has to decide or act: technical debt, a risk, an uncertainty, an issue with the plan. E.g. "are the 120 seconds kept for retries still right?"; "the interface became asynchronous, and the jobs task builds on it".
    - There are no marks for who has to act (FYI, blocked by architect, blocked by user): the funnel finds that out.
    - Not spam: what is worth reporting is calibrated in config prompts. Files stay on disk; the architect can scout/read instead of receiving pasted content.
    - Remarkables are never open and need no answer. The PM condenses them into a few lines of the iteration summary; all of them are on the dashboard and in the history (see ConcernHistory).

### Concerns funnel

- [[ConcernsFunnel]] Concerns include discovered technical debt, issues with the plan, pre-existing test failures, and issues with the implementation and pre-existing code. A concern is a claim, not an order: each stage first asks whether it is real, whether it is material, and whether acting on it is a net gain. Dismissing it is a normal result.
    - Funnel order: implementer → reviewer → PM → plan checker → architect → [top architect] → owner. Each stage settles what it can — the lower and earlier, the better — and passes up only the rest:
        - inside the task flow, what is small and in scope is fixed, not reported (see TaskContract). The reviewer, or without it the last agent, dismisses what is not real or not material; the rest goes up with the outcome. Findings on the task's own work are settled in the flow as well (see ReviewAdjudicationAgent);
        - then deduplication: first mechanical (the same text), then by the PM (the same thing in other words), against open and already decided concerns;
        - the PM settles what needs no technical judgement: it is outdated, it is a trifle, it belongs into a pending task. It makes a new task only of a clear follow-up or an upscope, and the plan checker reviews that task (see FollowUpReview). It decides whether a concern blocks the rest (makes the remaining work wasteful). Everything else needs a technical review and goes to the plan checker;
        - the plan checker decides itself, within the architect's direction: dismiss, or a task. A concern that a follow-up task raises is judged like any other; what keeps such chains short is the review of follow-up tasks (see FollowUpReview);
        - the architect gets only what changes his direction — a pattern across tasks, a cross-layer or interface change, a conflict with the intent — with the decisions made below him. He answers in the plan, and the PM carries the answer into the record. What the plan says nothing about is closed as "not taken up by the architect";
        - the owner gets what only he can decide or provide: once, in the iteration summary, with what the factory does until he answers. Then it is off the agents' table until his steer; the closing report lists it if it is still open.
    - No concern reaches the architect raw: the reviewer, the PM or the plan checker has judged it first. No gate result, pipeline outcome or kind of concern invokes him directly.
    - Each concern ends with one decision — dismissed, duplicate, part of task X, new task Y, addressed, not taken up — with who decided and the reason in one line. Then it leaves the agents' context.
    - Each stage sees a different scope: the implementer one task, the reviewer its diff against the task, the architect the epic's interactions, layers and sequence. That perspective gap is the point — it holds even between same-class models (or humans), which is why the task flow uses separate steps rather than one agent doing everything. Sample and investigate whether it works as intended.
    - Implementers tend to over-report trivia; the reviewer decides what is worth passing up. Even a same-model reviewer with a different focus adds a lot. In the default config the task reviewer is a task-level agent.
- [[FollowUpReview]] The plan checker reviews every follow-up task adversarially before it is dispatched: is it quality or scope creep? It tries to argue the task away and keeps it only when it can name what stays broken without it. For a task that it makes of a concern itself, this question is part of the decision. A reviewer's minor follow-up belongs to its own task and is not meant here.
    - Quality, the task stays: what "done" asks for (see DoneCriteriaAndDebtTracking) — a known bug, a goal slug that is not met, debt this goal has created, behavior somebody relies on and no test covers. E.g. "a merge that lands after the review is never reviewed".
    - Scope creep, the task is dismissed: a case nobody has, hardening against what no run has hit and no shipped config produces, a generalization or polish the goal does not ask for. E.g. "the lint check misses a way of reading a variable that no test uses".
    - In between, it is made smaller, or goes into a pending task or the milestone's sweep.
    - The plan checker sees what the task came out of, with the earlier follow-ups on the same topic. When they keep coming, the question is the topic itself: a simpler solution, or living with the gap. What changes the architect's direction goes to him.
    - One turn judges everything that is waiting, concerns included (see ConcernUrgency). CI/CD repairs (see CICDBlocking, FlakyGateFailure) and tasks the owner asked for in a steer do not wait for it.
    - Self-improvement samples both errors: tasks that were not worth it, and dismissed ones that came back as a real problem.
- [[ConcernUrgency]] Decisions are debounced, not held to the iteration end: as soon as the DAG is free enough, an agent with already established context (PM or a PM assistant) decides, and the plan checker right after it where its review is needed.
    - A concern that prima facie blocks dependent tasks — blocked, moot, do not integrate, an upscope — gets a quick decision.
    - A gating concern — work cannot sustainably proceed until it is resolved (tests do not launch, the whole build fails), or a steer or defect claimed to render the whole plan moot — blocks dev dispatch (spikes still go, see FeatureCICDConcern).
    - A flaky, slow or pre-existing test failure is urgent but never gating (see FlakyGateFailure).
    - Any other concern blocks only tasks dependent on its resolution. Gate concerns go first; the others are aggregated and resolved as soon as no dispatchable task remains at the designed parallelism — tasks blocked by concerns starving dispatch beyond the semaphores.
    - Infrastructure that stops all work is not a concern: the kernel retries, or ends the launch when only the owner can fix it (see InfraRetry).
- [[ConcernHistory]] The kernel writes all concerns with their decisions, dismissed ones included, and next to them the remarkables, into one file: what, how often raised and by whom, who decided, why, and which task came out of it.
    - All agents of the architect flow have access to it: architect, subarchitects, code and delivery reviewers, second opinion, previous-run assessor. The context pack summarizes what was decided since the last plan and names the file, for reading on demand. A concern dismissed below may still make the architect rethink the plan: he brings it back by changing the plan, a reviewer by a finding to him. Nobody has to confirm the decisions.
    - The same concern raised again is one concern with a count, and its decision stands. With new evidence it is judged again, the earlier decision attached.
    - The user can override a decision (see AllConcernsAndRemarkables).

- [[ConcernIsNotAHospel]] All flows with appropriate kernel checks must be configured to allow concerns to be reviwed and dismissed. It is well known then human and agents alike tends to have unnessary broad concernns. Specifically
  - [[ConcernsByDeveloper]] Concerns by developer agents are first adjudicated by Reviwer in default flow, and if not dimissed, go up to the funnel
  - [[ConcernsByQA]] Concerns by QA specific to task can be pushed back by developer, on surrouncding code are first adjudicated by Reviwer if not dimissed, go up to the funnel
  - [[ConcernsByReviwer]] Concerns by last agent in task flow (or to be more precise concerns  that left task flow) are 
     - Configuration driven : can be filtered  by separate agent(s) - claude approach or 
        - Pushed back by developer
        - On last turn, see DismissionOfTrivialUpscope
  - [[DismissionOfTrivialUpscope]] If simple upscope follow up task is emitted by PM without technical review, first agent in task chain prompt/it's output schema advised to review if it is a valid concern and dismiss otherwise. Task flow stops if task is just to address upscope, or continue on the rest of task if added to normal development tasks.
  - [[CodeReviewerConcerns]] If (optional) Code Review happens before architect, Architect take concerns only under advisement
  - [[PlanCheckerConcers]] Taken by Architect under advisement only
  - [[SubArchitectConcerns]] Subarchitect have option to raise concers on issues outside of their domain. Such concerns are 
      - Section in their plan
      - Get critized by PlanChecker
      - Go to top Architect on his next turn
- [[ArchitectCanReviewConcerns]] Architect (and subarchitects) get access to folder with concerns and their handling, and can adjust plan to change handling