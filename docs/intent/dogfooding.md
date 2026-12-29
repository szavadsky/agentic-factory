# Dogfooding

### How the factory is bootstrapped

- [[ctxOnly:BootstrapOperatorWorkflow]] CRITICAL — the factory is built by running itself, launch by launch:
    - The factory is run by an "operator" bootstrapping harness using the supplied skill; it assesses friction and switches config.
    - By default the factory is started with the goal "Review intent file and make sure that everything specified in intent is built, tested, and documented."
    - Merge to main after each launch; landing and promotion are operator work until the owner says otherwise. Code after each launch lands on `main` of the agentic-swarm repo.
    - Depending on how much waste/friction it sees, the operator can: emergency repair DIY, launch a separate repair goal through the factory, or just steer observed concerns and let the factory self-heal.
    - The operator session gives requirements — which subset of the intent is the current phase — operates, recovers from major issues, and reports bugs and incidents as steers. It does not prescribe milestones or plans.
    - During self-improvement the architect is concerned with both mechanical solidity and agentic behavior — e.g. how useful review feedback was — and may plan spikes that investigate previous sessions' behavior.
- [[BootstrapPreviousRunAssessor]] A separate configured agent in the architect flow, before the top architect, assesses the previous run — including kernel records and logs, read-only (see KernelRecordsSeparation) — for friction, waste and behavior against the intent, and prepares the context pack. Extra to operator steers, which the PM handles. Self-build config only (other projects add their own steps, ConfigurableFlowsAndOptions).
- [[BootstrapPinnedPromotion]] Self-build launches run the live goal checkout (see LaunchFromCheckout). Pinned builds are for recovery only: when the live code cannot launch, the operator promotes a known-good commit after its gates pass and launches from the pin. In self-build mode the architect or PM may insert a `promote` task: the launch stops; the operator lands the code, repairs, steers the issues.
    - A red pin record warns and the launch proceeds with the reason recorded; it never refuses a launch by itself. A launch from a pin whose gate record is missing or unreadable is a config error, not a red pin.
- [[SelfBuildTaskFlowPresets]] Task flows configured during self-build. `nogit` — the task MIGHT be specified to produce files outside of git. `*` — escalation of the implementer is supported.
    - "fact finder" (`nogit`) → delivers md, documents behavior, researches libraries and best practices; single agent.
    - "PoC"\* (`nogit`) — develop something without production intent (one of many options); implementer → reviewer.
    - Normal\*: implementer (implement, automated test) → QA (may request changes up to 2x): ensure no regressions in automated tests, simplify/reduce code size of tests, add tests for edge cases as needed, ensure interfaces are separate and have the right amount of docs → reviewer (correctness, scope, plan adherence or reasons to diverge).
    - ComputerUse: same as Normal, with a user tester (browser).
    - trivial — one-off assignment requiring no review, e.g. rollback.
    - noqa\* — implementer + reviewer (docs only, no functional changes).
- [[AnalysisTaskFlow]] `nogit` If a design decision requires focused analysis, the architect may issue a task to analyze tradeoffs, design non-trivial demarcation, etc. The task is smaller than the overall scope of the goal and deserves a focused context. It may produce a report (an orchestration artifact) or change the git tree (design docs, interfaces, test plans, etc.).
- [[SelfBuildArchitectFlowRotation]] Rotate between architect flows: one where the architect owns overall status, and one where separate dedicated agents (still architect-level) adversarially review the status and the codebase, and the architect takes their review as input and adjudicates.
- [[ctxOnly:AllFlowsAreConfigurable]] The flows above are the default config and what we believe works for scalable software development. Different situations may require extra flows, e.g. specialized requirement-traceability flows, gherkin test plan development, etc.
- [[ArchitectPMPromptTemplatedByFlow]] Options to incorporate tasks of a certain kind into development flows are NOT hardcoded in the PM, architect, or architect-review prompts. They are templated: config specifies grouping and "when to issue", and the template engine creates the prompts.
- [[MultiRepoProjectsDogFeed]] During bootstapping launches, operator alters single repo and multirepo (adding few dummy repos to local checkout)
- [[DogfeedCheckReview]] During self-build only, a prompt overlay (see PromptOverlay) asks the architect, the second opinion and the task reviewers to review every kernel check adversarially: what if the check is buggy, misconfigured or flaky? It must have an escape path, so work is never stuck behind a wrong check. No kernel mechanism enforces this. For other projects, checks are declarative: what their config declares.
