# Stack and delivery

### Stack

- [[TypeScriptStackAndLint]] TypeScript (bun): linted, autoformatted. The factory applies CleanCodeGuidelines to itself: autoformat, lint, schema checks of all schema-enforced files and configs.
    - For the factory's own code, lint enforces, as failures (see LintFailOrOff), code complexity, file size, function length and separation of interface from implementation, with thresholds in the lint config — e.g. functions up to ~120 lines in source and ~300 in tests, with complexity limits split the same way where the linter allows. For target repos, separate files stay a preference.
    - `.sh`: minimize; ZERO real logic in sh.

### Dependencies

- [[DependencyLicensing]] No dependency, front end or back end, may restrict what adopters of this MIT project can do with it. This covers runtime, optional and development dependencies, their transitive dependencies, icons and fonts. Allowed: permissive licenses (such as MIT, ISC, BSD, Apache-2.0, BlueOak), and weak copyleft (LGPL, MPL, EPL) for libraries used unmodified as ordinary packages (such as `elkjs` under its EPL-2.0 option). No GPL, AGPL, SSPL, source-available or proprietary licenses. Dual licensed (eg GPL and MIT) are ok.  From open-core products use only the open-source edition: no license key, watermark or paid-tier feature (such as AG Grid Enterprise, SVAR Gantt PRO, MUI X Pro). The one exception is a harness vendor's own SDK pulled in by an optional harness adapter (such as the Claude Agent SDK behind `claude-agent-acp`), installed from the vendor's package and never bundled or redistributed by us. The license is checked when the dependency is added or upgraded across a major version; licenses change between majors (such as PrimeReact, no longer MIT at 11).

### Delivery

- [[FactoryPluginDelivery]] The factory is a plugin with a skill "run factory": where to put the intent, how to configure, what to launch, what to see, where the user sees the HTML; kernel and config are skill resources. Harness agnostic: Claude Code plugin manifest format and SKILL.md skills.
- [[LaunchFromCheckout]] Every launch, dogfooding or not, works directly from a source checkout; a release or pin is a supported option, not a requirement.
- [[PromptGuide]] The skill's config guide explains how to change prompts in config and overlay them (see PromptOverlay).
- [[RootReadme]] A root `README.md`, absolute minimum: what it is, how to install, pointers to the skill and docs. The factory's own reference docs live in the skill's resource files, not in a long plugin README. Principles and their rationale live only in INTENT: no second principles document that can drift from it. README shall include 1-2 anomated screenshots taken during dogfeeding from dashboard.
- [[SelfImprovementPlugin]] The repo contains an extra self-improvement plugin: the bootstrap-specific, reusable part (flows) plus a skill for the self-improvement runner; machine-specific config (harnesses, subscriptions, folders, sandbox) only as an example.
- [[RepoFactoryConfig]] The repo has its own factory config — commented, as an example (repo-specific layer).
- [[ContributingDoc]] A minimum `CONTRIBUTING.md` — short, not bloated.
- [[PitchDocument]] A pitch document (written as a task by the escalation model), including an SVG diagram showing the key actors. Illustrated with real time screenshots from dashboard during gog feeding. 
- [[KernelCliCommands]] The kernel CLI is self-documented and covers whatever efficient operation requires: project status with schema-defined output (JSON/YAML), queries over kernel records, artifact cleanup, stats and cost extraction, log level, etc. It checks if config changed and reloads before each turn. An edit that cannot be loaded keeps the running config; an outbox message says the config cannot be loaded.
