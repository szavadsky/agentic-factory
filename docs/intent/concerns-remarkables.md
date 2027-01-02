# Concerns and remarkables

### Two lists

- [[RemarkablesCalibration]] Next to what was achieved, every outcome has two separate lists:
    - **Remarkables**: what the next stage should know because it differs from the plan or adds to it. Nobody has to decide anything. E.g. "tests now run with at most 6 workers"; "the plan proposed a JSON file, I used SQLite; nothing else builds on it".
    - **Concerns**: somebody above has to decide or act: technical debt, a risk, an uncertainty, an issue with the plan. E.g. "are the 120 seconds kept for retries still right?"; "the interface became asynchronous, and the jobs task builds on it".
    - There are no marks for who has to act (FYI, blocked by architect, blocked by user): the funnel finds that out.
    - Not spam: what is worth reporting is calibrated in config prompts. Files stay on disk; the architect can scout/read instead of receiving pasted content.
    - Remarkables are never open and need no answer. The tech lead reads those of the tasks that ended since his last look, because they may change what open tasks build on (see ExecutionReview). The PM condenses them into a few lines of the iteration summary; all of them are on the dashboard and in the history (see ConcernHistory).

### Concerns funnel

- [[ConcernsFunnel]] Concerns include discovered technical debt, issues with the plan, pre-existing test failures, and issues with the implementation and pre-existing code. A concern is a claim, not an order: each stage first asks whether it is real, whether it is material, and whether acting on it is a net gain. Dismissing it is a normal result.
    - Funnel order: implementer → reviewer → PM → tech lead → architect → [top architect] → owner. Each stage settles what it can — the lower and earlier, the better — and passes up only the rest:
        - inside the task flow, what is small and in scope is fixed, not reported (see TaskContract). The reviewer, or without it the last agent, dismisses what is not real or not material; the rest goes up with the outcome. Findings on the task's own work are settled in the flow as well (see ReviewAdjudicationAgent);
        - then deduplication: first mechanical (the same text), then by the PM (the same thing in other words), against open and already decided concerns;
        - the PM settles what needs no technical judgement: it is outdated, it is a trifle, it belongs into a pending task. It files a task itself only for a simple upscope (see DismissalOfTrivialUpscope). It decides whether a concern blocks the rest (makes the remaining work wasteful). Everything else goes to the tech lead;
        - the tech lead decides himself, within the design: dismiss it, put it into an open task, or write a task (see FollowUpReview). A concern that such a task raises is judged like any other;
        - the architect gets only what changes his direction, goes beyond the design — a pattern across tasks, a cross-layer or interface change, a conflict with the intent — or is work the goal can do without, with the decisions made below him. He answers in the plan, and the PM carries the answer into the record. What the plan says nothing about after a full consult is closed as "not taken up by the architect";
        - the owner gets what only he can decide or provide: once, in the iteration summary, with what the factory does until he answers. Then it is off the agents' table until his steer; the closing report lists it if it is still open.
    - No task concern reaches the architect raw: the reviewer, the PM or the tech lead has judged it first. No gate result, pipeline outcome or kind of concern invokes him directly. The concerns of the code review and of the second opinion he takes under advisement (see CodeReviewerConcerns, SecondOpinionConcerns); a subarchitect's reach the top architect through its plan (see SubArchitectConcerns).
    - Each concern ends with one decision — dismissed, duplicate, part of task X, new task Y, addressed, not taken up — with who decided and the reason in one line. Then it leaves the agents' context.
    - Each stage sees a different scope: the implementer one task, the reviewer its diff against the task, the architect the epic's interactions, layers and sequence. That perspective gap is the point — it holds even between same-class models (or humans), which is why the task flow uses separate steps rather than one agent doing everything. Sample and investigate whether it works as intended.
    - Implementers tend to over-report trivia; the reviewer decides what is worth passing up. Even a same-model reviewer with a different focus adds a lot. In the default config the task reviewer is a task-level agent.
- [[FollowUpReview]] Work that comes up during the execution is approved by whoever owns its reach.
    - Within the design: the tech lead. He approves anything reasonable that fits the design and serves the goal, broken or not: a shared foundation, compact tests, better documentation, an obvious bug the goal would otherwise have to work around.
    - Beyond the design: the architect. E.g. a new abstraction layer, a security concept, a changed contract between parts, or work the goal can do without. The task is on hold until he plans, defers or drops it (see ExecutionReview). Where he has already planned how to decide, e.g. a design review whose choice is to be followed, no second approval is needed.
    - Of no use to the goal: the tech lead, or later the architect, dismisses it with a one-line reason. E.g. a case nobody has, hardening against what no run has hit and no shipped config produces, polish.
    - CI/CD repairs (see CICDBlocking, FlakyGateFailure), tasks the owner asked for in a steer and simple upscopes need no approval. A reviewer's minor follow-up belongs to its own task and is not meant here.
    - The tech lead sees what the work came out of, with the earlier follow-ups on the same topic. When they keep coming, the question is the topic itself: a simpler solution, or living with the gap.
    - Self-improvement samples both errors: tasks that were not worth it, and dismissed ones that came back as a real problem.
- [[ConcernUrgency]] Decisions are debounced, not held to the iteration end: as soon as the DAG is free enough, an agent with already established context (PM or a PM assistant) decides; what needs the tech lead waits for his next look, or calls him at once when it blocks other work (see ExecutionReview).
    - A concern that prima facie blocks dependent tasks — blocked, moot, do not integrate, an upscope — gets a quick decision.
    - A gating concern — work cannot sustainably proceed until it is resolved (tests do not launch, the whole build fails), or a steer or defect claimed to render the whole plan moot — blocks dev dispatch (spikes still go, see FeatureCICDConcern).
    - A flaky, slow or pre-existing test failure is urgent but never gating (see FlakyGateFailure).
    - Any other concern blocks only tasks dependent on its resolution. Gate concerns go first; the others are aggregated and resolved as soon as no dispatchable task remains at the designed parallelism — tasks blocked by concerns starving dispatch beyond the semaphores.
    - Infrastructure that stops all work is not a concern: the kernel retries, or ends the launch when only the owner can fix it (see InfraRetry).
- [[ConcernHistory]] The kernel writes all concerns with their decisions, dismissed ones included, and next to them the remarkables, into a folder: what, how often raised and by whom, who decided, why, and which task came out of it.
    - All agents of the architect flow have access to it (architect, subarchitects, code and delivery reviewers, second opinion, previous-run assessor), and so has the tech lead: a topic that comes back is judged with its past. The context pack summarizes what was decided since the last plan and names the folder, for reading on demand. The architect and subarchitects may change how a concern was handled by adjusting their plan, e.g. bring back one dismissed below; the tech lead may do so within the design by a task; a reviewer does so by a finding to them. Nobody has to confirm the decisions.
    - The same concern raised again is one concern with a count, and its decision stands. With new evidence it is judged again, the earlier decision attached.
    - The user can override a decision (see AllConcernsAndRemarkables).

### Who judges a concern

- [[ConcernIsNotGospel]] All flows, with their kernel checks, must allow concerns to be reviewed and dismissed. It is well known that humans and agents alike tend to raise unnecessarily broad concerns. Specifically:
    - [[ConcernsByDeveloper]] In the default flow the reviewer adjudicates the developer's concerns first, those of "blocked" and "do not integrate" included; what he does not dismiss goes up the funnel. "Moot" goes up at once (see TaskFlowEndings).
    - [[ConcernsByQA]] The developer may push back on QA's concerns about the task itself. QA's concerns about the surrounding code are adjudicated first by the reviewer; what he does not dismiss goes up the funnel. He does not dismiss a gate failure that QA confirmed as pre-existing or flaky (see FlakyGateFailure).
    - [[ConcernsByReviewer]] The concerns of the last agent in a task flow (more precisely, the concerns that leave the task flow) are handled by configuration:
        - filtered by one or more separate agents, the Claude approach (see ReviewAdjudicationAgent); or
        - pushed back by the developer, only when he gets a turn anyway (changes, a minor follow-up), with no extra turn; otherwise the PM judges them.
        - For an upscope from the last turn, see DismissalOfTrivialUpscope.
    - [[DismissalOfTrivialUpscope]] The PM may send a simple upscope follow-up task to dispatch with no technical review. The prompt and output schema of the first agent of its flow then ask that agent to check whether the concern is valid, and to dismiss it otherwise. If the task only addresses the upscope, the flow stops there; if the upscope was added to a normal development task, the rest of the task goes on.
    - [[CodeReviewerConcerns]] The architect takes the concerns of the (optional) code review, which runs before him, under advisement only.
    - [[SecondOpinionConcerns]] The architect takes the concerns of the second opinion under advisement only (see AdvisoryPlanReview).
    - [[SubArchitectConcerns]] A subarchitect may raise concerns on issues outside its domain. Such concerns:
        - are a section of its plan;
        - are critiqued by the second opinion on that plan, which is advisory: the subarchitect decides;
        - go to the top architect on his next turn.
