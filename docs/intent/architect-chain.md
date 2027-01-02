# Architect chain

## Architect flow output

- [[MDPlanIsOnlyOutput]] As the architect is expensive token-wise, the demarcation between the kernel and the architect flow is not a fancy schema-driven output: it is an md file, hereinafter called the **plan** (and, once per goal execution, the **closing report**, see ClosingReport). The only check, and the only reminder the architect gets, is that all goal slugs (`ctxOnly` excepted) are mentioned in the plan — a working document that changes in each iteration — and in the closing report.
    - The kernel reads nothing else out of the plan: tasks, dependencies and subarchitects are taken out by the PM (see PMIsArchitectIntentExecutor). There is no outcome file with a decision, concerns or answers beside it.
    - The other agents of the architect flow write md too, for the architect and the operator, not for the kernel.
- [[PlanIsDocumentOfRecommendedShapeMentionedInPrompt]] The prompt recommends the shape below. The kernel does not check it; a section with nothing to say is left out.
    ```markdown
    # Technical direction: <goal>

    ## State
    - done: goal slugs, a comma-separated list; a line of its own where there is something new to open (screen, command, config, doc, test)
    - done with caveats: slug, what is weak or missing
    - to redo: slug, what exists but does not meet the intent, and why

    ## Design
    - today's gaps → target user experience; how the parts work together
    - alternatives, tradeoffs, choice or what will settle it
    ### <topic>: who provides what to whom
    - how it can fail; how to test the boundary and the integrated result
    - constraints and why; possible approaches and what implementers decide

    ## Decisions
    - choices that still bind, one line each with the reason

    ## Execution
    - the road from today to the target: what comes first and why, what runs in parallel, foundations that several milestones share, where results are integrated and reviewed; a small diagram where it says more than a list
    - priorities: what the goal stands or falls with, what can wait, what to give up first
    - deferred: tasks the goal can do without for now, each with its reason

    ## Milestones (most important first)
    ### <name>: <title>
    - serves: goal slugs; for a foundation, an analysis or a clean-up, what it enables and for which slugs
    - done: deliverables and what a user can demonstrate
    - direction, design topics it builds on, known issues, solution space
    - outline: the pieces of work (see ExecutionOutline)
    - limits, each with its reason
    - after: what has to land first
    - tasks: only those whose cut matters to him or that he marks complex, spikes included

    ## Subarchitects (saga, see SubarchitectIntentFromPlan)
    Where independent areas need focused ownership:
    ### <epic>: <title>
    - launch: now | not yet, and what it hinges on | not this iteration, its plan stands
    - intent: goal slugs by name, new slugs with their text, what is not in it
    - design topics it builds on, epics it comes after

    ## Concerns (subarchitect, see SubArchitectConcerns)
    - issues outside the epic's domain, for the top architect

    ## Open questions
    - slug or topic TBD: what is unknown, what settles it (a spike, the owner), what waits for it, the default until then

    ## Answers
    - steers, concerns and parked tasks that reached him, findings of the reviewers: what was decided
    ```
- [[DirectionNotSpecification]] The plan gives tasks and subarchitects technical direction and leaves them room as competent implementers. A design topic says what a part has to provide, who uses it, and the known pitfalls and edge cases — functional requirements, not a definition: "web and jobs look up a session by token; jobs ask for hundreds at once, so support many, or pages", not a signature. Define a shared contract precisely where needed. A class or implementation sketch for a risky or non-trivial choice illustrates an option, not an instruction to copy it (see ArchitectRole).
    - The implementer builds on it and may deviate where he finds something better. Where others build on the same topic, he records a concern with the reason and the new shape, and the PM passes it on to them (see ConcernsFunnel).
- [[ExecutionOutline]] The plan outlines the execution; it does not specify it. Most of what a consult costs is reading, so thinking the execution through adds little; what it must not do is close the solution space.
    - For each milestone the architect outlines the pieces of work: what each achieves and why, what it builds on and who builds on it, order and priority. Where the way is not obvious he adds guidance: the hard part, the options and their price, the traps, what would settle a doubt.
    - The measure: a competent engineer can start on a piece without asking why, for whom and where it bites, and still chooses the solution. Steps, lists of files or tests, and code are not part of it. E.g. "one reader for both outcome formats, so that resume and status stop disagreeing; the dashboard comes next; old records lack the version field", not "add `readOutcome()` to `store.ts` and call it from A, B and C".
    - The cut is a proposal: the PM makes tasks of it, the tech lead splits, merges, reorders or retypes them as the execution shows (see ExecutionReview).
- [[PMIsArchitectIntentExecutor]] The PM extracts from the plan, with no re-interpretation, tasks, dependencies and subarchitects (and which subarchitects are active in the current iteration), and what the architect decided about the concerns that reached him (see ConcernsFunnel). In a saga the PM of the top plan therefore runs before the subarchitects (see SagaArchitectPlanning).
    - The PM makes the pieces of the outline tasks and words them; where a milestone has only a direction, it splits it. Goal, limits, order and design text go over unchanged; design topics are handed over whole, word for word (see PlanToTaskReconciliation).
    - The PM's reading is reasonable, not technical. It settles formal matters itself — a milestone called by another name, a task without a done-when. The architect is not involved in formal matters: his job is technical tradeoffs, design and execution strategy. What is technically open stays open in the task: the implementer is competent to interpret it, and the tech lead, the PM's technical counterpart, alters the task where the execution shows the need (see ExecutionReview).
    - Key pitfall to avoid: the PM inventing technical constraints and decisions the architect never intended. It passes a reasonable portion of the plan to the task flow and lets that technically competent chain do the work.
- [[SubarchitectIntentFromPlan]] A subarchitect gets his intent from the plan:
    - The architect names the goal slugs the epic takes over and writes only what is new: a slug with its text where the goal has none (e.g. a foundation layer), and what is not in the epic. The PM lists the subarchitects; the kernel copies the text of the named slugs word for word and builds the epic's intent file, in the same format as the goal's intent. The epic's plan is checked against it for slugs the same way.
    - The architect may change an epic's intent in any iteration. The kernel renders the diff and passes it to the subarchitect and the epic's PM.
    - Not every subarchitect is needed in every iteration; the plan says which ones to launch now.
    - When the scope of an epic, or the need for it, hinges on a spike, it is not launched yet: the spike runs under the architect's own plan, and he decides in the next iteration. When it does not, the spike goes into the epic's intent ("investigate XYZ and proceed based on the result") and the subarchitect starts now.
- [[ClosingReport]] The architect (in a saga, the top one) writes the closing report when there is nothing more to dispatch: time to exit, either fully delivered or partially delivered and blocked. There is no other flag for done or blocked. The report gets a second opinion like the plan does, where that agent is on; if the architect still stands by the report after it, the run stops and the report goes to the operator. A relaunch continues from the plan, and the next closing report replaces this one. Recommended content:
    - first line: delivered, or partially delivered and what blocks the rest (e.g. "blocked: Windows timing needs a Windows host");
    - every goal slug: how it is satisfied, with something the user can open (screen, command, config, doc, test), or why it is not;
    - how to try it;
    - key decisions and tradeoffs, with the options that lost;
    - what is left: known limits, debt, what the owner has to decide or provide.

## Architect flow ownership

- [[NotwithstandingModelCostOptimization]] The responsibilities below are allocated to one or more architect-grade models in the flow. Context preparation, fact discovery, etc. run on lower-grade models; reasoning and judgement on these responsibilities are always left to the architect-grade model. Task-tier deciders — the tech lead's technical decisions, the PM's park calls, reviewers, a task-tier second opinion (see ContextAndFocus) — act within the architect's direction; only the responsibilities below are reserved for architect grade.
- [[ArchitecturalResponsibilitiesPrompt]] The requirements below are traced to the prompts and output shapes of the architect flow's agents.
- [[ArchitectureRoleAllocation]] Who does what in the architecture group of the shipped config. The architect's prompt always carries every duty below, except the second opinion. Where a separate agent has taken one, the only difference is a line pointing to its report: "Already considered by a peer model in {file}. Build on it; check for yourself what looks wrong, and overrule it where you disagree." Switching the agent on or off is the whole configuration.
    - Architect, always: tradeoff analysis, demarcation, interface direction, decomposition, the plan and the closing report.
    - Code review (software projects; separate agent, on; when off, the architect does it himself): quality and correctness of the code as far as they matter for the goal or the subarchitect's area, compactness, test quality. It runs before the architect.
    - Delivery review (separate agent, on), the voice of the customer: delivered scope and its quality, usability, documentation, tutorials.
    - Previous-run assessment (self-build only; separate agent, on): how the factory behaved in its own run against the intent (see BootstrapPreviousRunAssessor).
    - Second opinion (separate agent, on): another model reads the plan or the closing report and answers in writing; the architect is asked to consider it thoroughly and improve. One pass, no cycle, no veto (see AdvisoryPlanReview). With the agent off there is none: nobody gives himself a second opinion.
    - Before planning, zero or more specialists can review the goal from different angles. Each writes Markdown; later steps can challenge or improve earlier reports. Initially review the existing product against the goal, without assuming a plan or epics. Skip what does not exist. Later, use relevant epic plans, summaries and concerns to judge the whole, especially gaps between parts.
    - The reviewers report findings; the architect judges them and decides. The architect or responsible subarchitect reviews any aspect not covered, including when no reviewer runs.
    - All of them can look up the concerns raised so far and how they were decided, dismissed ones included (see ConcernHistory).
    - All of this is how our flow is structured, not the kernel: none of these agents, steps or their order appears in the kernel or in its tests (see AgentGroups).
    - A brief consult (see ExecutionReview) carries none of these duties; he looks only as far as the questions need.

### All projects

- [[ArchDesign]] Decides what the delivery looks like (e.g. software layers, stack, report structure) within the scope of the intent and the project's constraints. Documents tradeoffs in the plan, and highlights tradeoffs, options and rationale to the operator in the plan and in the closing report.
    - Design the product and the work separately. Show how the parts combine, then group demonstrable deliverables into milestones and, where useful, independent epics. Distinguish choices made now from those that need research, a design spike, a PoC or another iteration.
- [[ArchPlanDeliveryAndMaintenance]] Produces and maintains the plan. He need not define exact tasks: he outlines the work (see ExecutionOutline), writes a task bullet only where its cut matters to him, and the PM writes the tasks (see PMIsArchitectIntentExecutor).
    - The plan says only what holds now. A closed milestone leaves it and its slugs move to State; there are no sections per iteration; history stays in the records and the iteration summaries.
- [[ArchTraceableDelivery]] Every non-`ctxOnly` goal slug is mentioned in the plan, in prose, and the section it stands in is its status. There is no separate delivery-status file or table.
    - State: done, or done with caveats — with key user-inspectable artifacts (front-facing interfaces, config files, test-case links with explanation) — or to redo, and then planned in a milestone as well.
    - Milestones and Subarchitects: planned. Slugs and plan items are many-to-many: foundational layers and platform code trace many requirements.
    - The trace may lead through something else: a foundation, an analysis or a clean-up names what it enables and for which slugs ("session store: Login and Audit both need it"). Work that cannot name that is scope creep.
    - Open questions: TBD, pending scope or uncertainty (spikes, foundational layers, the owner).
    - A partly delivered slug stands in more than one section.
    - In a saga the top plan names the slugs an epic took over and summarizes; their status is kept in the epic's plan.
    - The dashboard joins the places where a slug is mentioned, in the plans and in the PM's task files (see StatusAndDashboard).
- [[ArchScopeFocus]] The architect stays aware of his scope and focus — codebase size, design complexity, etc. When the scope is large, he MUST use at least one of:
    - define a subsystem/epic architect and use the saga flow (up to the configured recursion limit, default 1 — hierarchy depth 2, see SagaDepthAndLiveProof);
    - list some slugs as TBD (a comma-separated list is enough), pending foundation layers or spike research.
- [[UncertaintyHandling]] Where an uncertainty, open option, research question or PoC might materially change the tradeoff analysis, the architect leaves the affected slugs TBD: they do not merely depend on other tasks; they require the architect's adjudication. He may delegate the exploration and chain its outcome without another consult — e.g. PoC approaches A, B and C independently (or a designer), then a task implements the best or a synthesis, raising back to him only if a stated condition holds (Z does not work).

- [[Traceability]] The intent given to the kernel is an `.md` file.
    - For bigger goals, each separately analyzable slice is marked with a unique slug — `[[SliceSlug]]`, or `[[ctxOnly:SliceSlug]]` for context — in a subsection heading or at the beginning of a paragraph. Missing annotation is noted during triage and the intent is edited in place (dedicated agent).
    - The architect flow — the architect, the reviewer or dedicated agents — reviews delivery against each slug and keeps its status in the plan (see ArchTraceableDelivery).

### Software development projects

A project-type prompt fragment, selected by the process config and shipped as the default for software delivery; the base architect prompt carries nothing software-specific (see DomainAgnosticFlows). The architect flow detects every needed improvement within the intent's scope and reflects it in the plan:

- Decompose production code and tests together. Where they matter, weigh existing or third-party components against building, shared abstractions against simpler local code, and cover failure handling, testability, usability and the need for inline, user or design documentation.
- The architect decides what needs a wider review after integration. A couple of tasks rarely need more. For a larger piece, consider an elevated task to review the integrated result and usability and address problems found; at greater scale, separate design, code, usability, security or testability reviews may pay off. These do not replace each task's own checks.
- Clean code — [[ArchClean]], [[ArchCompact]]: [clean-code.md](clean-code.md)
- Tests, stack and CI/CD — [[ArchTest]], [[ArchStack]], [[ArchFastCICD]]: [checks.md](checks.md), [continuous-integration.md](continuous-integration.md)
