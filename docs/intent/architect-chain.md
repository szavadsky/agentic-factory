# Architect chain

### Architect flow ownership

- [[NotwithstandingModelCostOptimization]] The responsibilities below are allocated to one or more architect-grade models in the flow. Context preparation, fact discovery, etc. run on lower-grade models; reasoning and judgement on these responsibilities are always left to the architect. Task-tier deciders — the plan checker's technical decisions, the PM's park calls, reviewers, a task-tier plan reviewer (see ContextAndFocus) — act within the architect's direction; only the responsibilities below are reserved for architect grade.
- [[ArchitecturalResponsibilitiesPrompt]] The requirements below are traced to the prompts and output shapes of the architect flow's agents.
- [[ArchitectureRoleAllocation]] Who does what in the architecture group of the shipped config. Each duty is one prompt section with exactly one owner per architect: the separate agent when it is on, otherwise the architect, whose prompt then includes that section. Pre-flight rejects a duty with no owner or with two.
    - Architect: tradeoff analysis, demarcation, interface direction, decomposition, the plan and the delivery status.
    - Code reviewer (separate agent, on): quality and correctness of the code as far as they matter for the goal or the subarchitect's area, compactness, test quality.
    - Delivery reviewer (separate agent, on), the voice of the customer: delivered scope and its quality, usability, documentation, tutorials.
    - Plan reviewer (optional): reviews the architect's own output (see AdvisoryPlanReview).
    - Previous-run assessor (self-build only, separate agent at launch): analysis of the factory's own run (see BootstrapPreviousRunAssessor).
    - The reviewers report findings; the architect judges them and decides.

#### All projects

- [[ArchDesign]] Decides what the delivery looks like (e.g. software layers, stack, report structure) within the scope of the intent and the project's constraints. Documents tradeoffs in the plan, and highlights tradeoffs, options and rationale in the plan and in the done remarks to the operator.
- [[ArchPlanDeliveryAndMaintenance]] Produces and maintains the plan in two parts: the design — implementation flow, edge cases, architectural decomposition, milestones, scope, and blast radius during implementation — and per milestone a demoable done, the direction, known issues and the solution space, with task bullets where he wants to split or emphasize work (see PlanToTaskReconciliation). It need not define exact tasks: the PM writes them, and the relevant part of the design is carried into each task verbatim.
- [[ArchTraceableDelivery]] Creates and maintains the **delivery status**: a markdown file beside the plan, one line per slug, read by the architect flow and the operator — not a PM or plan-checker concern. It maps each non-`ctxOnly` slug in the intent to at least one of:
    - how it is already satisfied — key user-inspectable artifacts (front-facing interfaces, config files, test-case links with explanation);
    - what is planned to satisfy it — telegraphically, the plan items addressing it (slugs and plan items are many-to-many: foundational layers and platform code trace many requirements);
    - TBD, pending scope or uncertainty (spikes, foundational layers).
    - A deterministic check flags unmapped slugs and planned entries naming plan items that no longer exist.
    - In a saga, subarchitects own the rows of their epics' slugs: the top architect moves those rows into one delivery-status file per epic and leaves, for each moved slug, a summary row pointing at that file ("in <epic>: <status>"). The top architect summarizes; it does not maintain the moved rows.
    - When the goal is declared done, every entry becomes how it is satisfied, plus the key decisions made.
- [[ArchScopeFocus]] The architect stays aware of his scope and focus — codebase size, design complexity, etc. When the scope is large, he MUST use at least one of:
    - define a subsystem/epic architect and use the saga flow (up to the configured recursion limit, default 1 — hierarchy depth 2, see SagaDepthAndLiveProof);
    - list some slugs as TBD (a comma-separated list is enough), pending foundation layers or spike research.
- [[UncertaintyHandling]] Where an uncertainty, open option, research question or PoC might materially change the tradeoff analysis, the architect leaves the affected slugs TBD: they do not merely depend on other tasks; they require the architect's adjudication. He may delegate the exploration and chain its outcome without another consult — e.g. PoC approaches A, B and C independently (or a designer), then a task implements the best or a synthesis, raising back to him only if a stated condition holds (Z does not work).

- [[Traceability]] The intent given to the kernel is an `.md` file.
    - For bigger goals, each separately analyzable slice is marked with a unique slug — `[[SliceSlug]]`, or `[[ctxOnly:SliceSlug]]` for context — in a subsection heading or at the beginning of a paragraph. Missing annotation is noted during triage and the intent is edited in place (dedicated agent).
    - The architect flow — the architect, the reviewer or dedicated agents — reviews delivery against each slug and maintains the delivery status (see ArchTraceableDelivery).

#### Software development projects

A project-type prompt fragment, selected by the process config and shipped as the default for software delivery; the base architect prompt carries nothing software-specific (see DomainAgnosticFlows). The architect flow detects every needed improvement within the intent's scope and reflects it in the plan:

- Clean code — [[ArchClean]], [[ArchCompact]]: [clean-code.md](clean-code.md)
- Tests, stack and CI/CD — [[ArchTest]], [[ArchStack]], [[ArchFastCICD]]: [checks.md](checks.md), [continuous-integration.md](continuous-integration.md)
