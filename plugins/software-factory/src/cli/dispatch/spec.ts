/** Every CLI command and the flags each takes; dispatch's names and the help pages come from here. */

import {
  gate,
  minCores,
  minCpuPercent,
  minMemoryMb,
  priority,
  scope,
  semaphore,
  waitMs,
} from "./lease-options.js";
import {
  bigger,
  cause,
  configOnly,
  dir,
  dryRun,
  force,
  goal,
  intent,
  iteration,
  iterations,
  journal,
  json,
  launch,
  offline,
  onInfra,
  out,
  planCheckRounds,
  policy,
  probe,
  promptsOnly,
  renderedRunConfig,
  repo,
  role,
  runConfig,
  since,
  step,
  acceptance,
  stopFile,
  subscriptionUse,
  usd,
  values,
  wallMinutes,
  yaml,
} from "./options.js";
import type { CommandSpec } from "./types.js";

/** Every CLI command; dispatch's names and the help pages come from here. */
export const COMMANDS: readonly CommandSpec[] = [
  {
    name: "init",
    summary: "Create the repo config, goal directory and intent",
    options: [
      { option: repo, required: true },
      { option: goal, required: true },
      { option: intent },
    ],
    description: `Writes .factory/repo.yaml when it is missing, creates the goal directory and
copies --intent into <goal>/intent.md. Without --intent a short template is
written. An existing intent is never overwritten.`,
  },
  {
    name: "run",
    summary: "Run bounded iterations of one goal",
    options: [
      { option: repo, required: true },
      { option: goal, required: true },
      { option: iterations },
      { option: planCheckRounds },
      { option: wallMinutes },
      { option: usd },
      { option: subscriptionUse },
      { option: onInfra },
      { option: stopFile },
      { option: runConfig },
    ],
    description: `Loads the three config layers, runs pre-flight (models, effort, fallbacks,
binaries, roots, base gates), takes the goal lock, recovers interrupted records
and stale worktrees, then alternates one architect boundary with task dispatch.
Launch bounds (--iterations, --plan-check-rounds, --wall-minutes, --usd,
--subscription-use) and --on-infra default from the run config; creating the
stop file (default <goal>/STOP) halts new agentic launches gracefully.
Prompt-contract findings and a red pin gate warn in status; an unpromoted
self-build tree, a missing or unreadable pin gate record, or a required prompt
that cannot be rendered, refuses the launch.
State is derived from <artifactRoot>/<goal>/tasks and <recordsRoot>/<goal> (default <worktreeRoot>/.records/<goal>); there is no state
file. Exit: 0 done, 1 failure, 2 blocked, 3 launch bound / stop file / promote, 130/143 signal.`,
  },
  {
    name: "canary",
    summary: "Probe one harness/model combination with the canary turns",
    options: [{ option: bigger }, { option: runConfig }],
    positionals: "<harness/model>",
    description: `Probes one \`<harness>/<model>\` combination through the same harness
factory a \`run\` launch uses: a trivial prompt, a standalone task, and
with \`--bigger\` the bigger architect leg. The bare token \`bigger\` after
the combination selects the same leg; any other trailing token is refused.
The turns run in an isolated temp directory and never touch a goal checkout
or artifact.
\`--run-config <path>\` names the run config whose harnesses and session
policy the probe uses. Exit: 0 pass, 1 fail.`,
  },
  {
    name: "status",
    summary: "Show derived state, parked causes and the last summary",
    options: [
      { option: repo, required: true },
      { option: goal, required: true },
      { option: runConfig },
      { option: json },
      { option: yaml },
    ],
    description: `Prints the state derived from task files and records, every parked cause, and
the path of the last iteration summary. --json derives and prints fresh status in
status.json's shape from current tasks and records; --yaml prints the stored
snapshot as YAML, derived when none exists. status.schema.json, written by
\`schemas\`, is the snapshot's published schema.`,
  },
  {
    name: "dashboard",
    summary: "Serve a goal's dashboard and write its local redirect page",
    positionals: "[<goal>]",
    options: [{ option: repo }, { option: goal }, { option: runConfig }],
    description: `Starts the local dashboard HTTP server for an active or finished goal on a
port from the configured range (default loopback 127.0.0.1:4340-4399), writes
the goal folder's redirect page with a fresh random token, and serves until
SIGINT or SIGTERM. Every request without the token is refused and advises
opening the local redirect page.`,
  },
  {
    name: "stats",
    summary: "Report turns, tokens, cost and waste per goal",
    options: [
      { option: repo, required: true },
      { option: goal },
      { option: json },
    ],
    description: `Reports turns, tokens, harness and list cost, unpriced turns and wasted turns
per goal. Without --goal every goal under the repo's artifact root gets a row.
--json prints the rows as JSON.`,
  },
  {
    name: "clean",
    summary: "Remove disposable worktrees, temp files and old session runs",
    options: [
      { option: repo, required: true },
      { option: goal, required: true },
      { option: runConfig },
    ],
    description: `Removes this goal's disposable worktrees (merged, finished and cancelled tasks, the merge scratch, and a landed goal's checkouts), files the atomic writers left under its artifact folder,
and session runs past run.sessions.keepRuns. Parked and unmerged worktrees stay,
as does a worktree with uncommitted work. Refuses while the goal is running.`,
  },
  {
    name: "records",
    summary: "Query the goal's records by step, role, cause or iteration",
    options: [
      { option: repo, required: true },
      { option: goal, required: true },
      { option: runConfig },
      { option: step },
      { option: role },
      { option: cause },
      { option: iteration },
      { option: json },
    ],
    description: `Prints the goal's append-only step records in append order, including a turn
that started but has not ended. --step filters by step id, --role by the step's
current configured prompt role, --cause by the typed cause kind and --iteration by iteration.
Output is YAML; --json prints a JSON array. Exit: 0 printed, 1 error.`,
  },
  {
    name: "since",
    summary: "Show what happened in a goal after a record or instant",
    options: [
      { option: repo, required: true },
      { option: goal, required: true },
      { option: since, required: true },
      { option: runConfig },
      { option: json },
    ],
    description: `Prints tasks first touched, concerns raised, rework done (r2+ implement rounds, QA findings, failed-then-green checks/merges, base advances) and merges, parks, finishes and cancels after --since, a record seq (02750) or ISO timestamp; the bound is included. --json prints the same report as JSON. Exit: 0 printed, 1 error.`,
  },
  {
    name: "steer",
    summary: "Drop a steering file into the goal inbox",
    options: [
      { option: repo, required: true },
      { option: goal, required: true },
    ],
    positionals: "<file | ->",
    description: `Atomically drops the file (or stdin) into mailbox/inbox. The architect reads it
at the next iteration boundary and answers in mailbox/outbox. A leading
\`urgent: true\` frontmatter block ends the current iteration early instead; \`at: boundary\` (or asking to wait for the boundary) holds it unprocessed until the next consult.`,
  },
  {
    name: "validate",
    summary: "Validate schema-enforced files with the gate's validators",
    options: [
      { option: repo },
      { option: step },
      { option: acceptance },
      { option: runConfig, value: "<file>" },
      { option: policy, value: "<file>" },
      { option: offline },
    ],
    positionals: "[<file>...]",
    description: `Validates each schema-enforced file with the same validators as the
schema-validation gate: tasks/*.md (with its directory's dependency graph and
flow existence against the merged process config), class.yaml, outcome.yaml, outcome/*.yaml,
mailbox/holds/*.yaml, repo.yaml, run.yaml, process.yaml, infra.yaml,
policy.yaml and rotation-policy.yaml. A repo, process or run file also gets the
non-model pre-flight checks — required aliases and chains, unregistered alias,
fallback harnesses, quota pools, task types and trivial-flow follow-ups,
portability edges, configured executables, writable roots outside the repo —
without launching a harness or probing a model. Prompt-contract findings warn, as at launch. --run-config <file> names a run
config explicitly, including a file not named run.yaml, and is the validated
file when no positional file is given; --policy <file> does the same for a
rotation policy. A run file also has every routed model (aliases and fallback
tiers) matched against the OpenRouter price table: an id it cannot price fails,
and an empty price cache fetches once, failing with "price table unavailable" if
the fetch fails. --offline never fetches and downgrades that cold-cache failure
to a warning naming the skipped check.
--acceptance names the facts file a launch folder's validate.ts passes: the
outcome then gets exactly the findings the kernel's post-turn read raises, with
no kernel record read; schema narrowing violations print as advisory and do not
fail. Without it, --step overrides the step in the sibling started.yaml; a
standalone outcome without either gets step-independent checks only.
Exit: 0 every file valid, 1 any invalid or of unknown kind.`,
  },
  {
    name: "schemas",
    summary: "Write every kernel schema as JSON Schema",
    options: [{ option: out, value: "<dir>", required: true }],
    description: `Writes every kernel file schema as JSON Schema, one <name>.schema.json per
artifact: task, outcome, qa, hold, class, infra, repo, run, process, gate,
status and record. Creates the directory. Editors and the artifact LSP
consume these files; the record schema is the shape factory records prints.
Exit: 0 written, 1 error.`,
  },
  {
    name: "prompts",
    summary: "Render every prompt for the loaded config (--dry-run)",
    options: [
      { option: dryRun, required: true },
      { option: repo },
      { option: runConfig },
      { option: values, value: "<file>" },
      { option: out, value: "<dir>" },
    ],
    description: `Renders every prompt the loaded config names, one \`<name>.md\` file per
render under --out using the caller-supplied values file (--values); without
--out the renders go to stdout, which also prints each top's variable
inventory and each include's chains/intersection/superset. Exit: 0 written,
1 error.`,
  },
  {
    name: "host-speed",
    summary: "Measure host speed for test timeout limits",
    options: [{ option: json }],
    description: `Measures a process start, a disk-synced file write and a git commit on this
machine under its present load, then reports the slowdown factor (>= 1)
relative to unloaded baselines. Other projects may call it to opt in to
measured timeout limits. --json prints the full measurement object.
Exit: 0 measured, 1 error.`,
  },
  {
    name: "unpack",
    summary: "Copy the shipped process config and prompts into a repo",
    options: [
      { option: repo },
      { option: force },
      { option: promptsOnly },
      { option: configOnly },
    ],
    description: `Copies the shipped config/process.yaml to <repo>/.factory/process.yaml and the
shipped prompts/ tree to <repo>/.factory/prompts/, preserving mirrored paths.
Existing destination files are never overwritten without --force; skipped
files are listed and the exit stays 0. --prompts-only or --config-only limits
the copy to one side, and they cannot be combined. --repo defaults to the
current directory. Exit: 0 copied or skipped, 1 error.`,
  },
  {
    name: "rotate",
    summary: "List, propose, render and record dogfeeding config rotations",
    positionals: "<subcommand>",
    options: [],
    subcommands: [
      {
        name: "list",
        summary: "List dimensions, value sets and current values",
        options: [
          { option: policy, value: "<f>", required: true },
          { option: renderedRunConfig, value: "<f>", required: true },
          { option: repo, value: "<r>" },
        ],
        description: `Resolves the run-config \`extends\` chain, process/repo layers, last recorded
slow/fast mode and read-only quota pool state, then prints each rotation
dimension with its layer, location, value set and current value. Exit: 0
printed, 1 error.`,
      },
      {
        name: "propose",
        summary: "Propose the next launch's single dimension change",
        options: [
          { option: policy, value: "<f>", required: true },
          { option: renderedRunConfig, value: "<f>", required: true },
          { option: journal, value: "<LOG.md>", required: true },
        ],
        description: `Reads the last journal rotation entry and proposes the next dimension and
value in policy order according to hold rules.`,
      },
      {
        name: "render",
        summary: "Render a validated child run config for the next launch",
        options: [
          { option: policy, value: "<f>", required: true },
          { option: renderedRunConfig, value: "<f>", required: true },
          { option: journal, value: "<LOG.md>", required: true },
          { option: out, value: "<f>", required: true },
          { option: probe },
        ],
        description: `Renders the proposed next launch config as a minimal \`extends\` child and
validates it before writing --out. With --probe, runs pre-flight leg probes.`,
      },
      {
        name: "record",
        summary: "Record a completed launch's yardsticks in the journal",
        options: [
          { option: policy, value: "<f>", required: true },
          { option: repo, value: "<r>", required: true },
          { option: goal, value: "<g>", required: true },
          { option: launch, value: "<runId>", required: true },
          { option: journal, value: "<LOG.md>", required: true },
          { option: renderedRunConfig, value: "<file>", required: true },
        ],
        description: `Computes yardsticks for --launch from kernel records and appends one
rotation entry block to --journal. --run-config is the rendered child the
launch ran with; it locates the run log and the recorded values.`,
      },
      {
        name: "fixture",
        summary: "Create or update a dogfeeding repo fixture",
        positionals: "multirepo",
        options: [
          { option: dir, value: "<path>", required: true },
          { option: repo, value: "<r>" },
        ],
        description: `Creates or fast-forwards the external multirepo umbrella fixture under
--dir: a clone of --repo's main plus two dummy repos and a repo-xml layout.
A --dir inside a git worktree is refused. See docs/multirepo/dogfeed-fixture.md.`,
      },
    ],
    description: `Operator tooling for dogfeeding config rotation: lists dimensions and current
values, proposes and renders validated child run configs, records launch
yardsticks and prepares multirepo fixtures. Run \`factory rotate <sub> --help\`
for subcommand details.`,
  },
  {
    name: "lease",
    summary: "Run a command or hold a script lease against the machine store",
    positionals: "<subcommand>",
    options: [],
    subcommands: [
      {
        name: "run",
        summary: "Run one command under a lease and end its processes with it",
        positionals: "-- <command> [args...]",
        options: [
          { option: gate },
          { option: semaphore },
          { option: scope },
          { option: repo },
          { option: runConfig },
          { option: waitMs },
          { option: priority },
          { option: minCores },
          { option: minMemoryMb },
          { option: minCpuPercent },
        ],
        description: `Acquires the requested semaphores and resource minimum atomically, runs <command>
[args...] with inherited stdio, terminates the command's process group (POSIX)
or Job Object (Windows) when it finishes or receives SIGINT/SIGTERM/SIGHUP,
releases the lease, and passes through the command's exit code (128+signal on
signal, 127 when not found, 126 on permission denied). Exits 75 when --wait-ms
expires.`,
      },
      {
        name: "acquire",
        summary: "Acquire a lease owned by the calling script process",
        options: [
          { option: gate },
          { option: semaphore },
          { option: scope },
          { option: repo },
          { option: runConfig },
          { option: waitMs },
          { option: priority },
          { option: minCores },
          { option: minMemoryMb },
          { option: minCpuPercent },
          { option: json },
        ],
        description: `Acquires the requested semaphores and resource minimum for the calling script (the
parent process of this CLI call) and prints the lease id to stdout (--json
prints metadata). The lease stays held until \`factory lease release <id>\` runs
or the calling script dies. Exits 75 when --wait-ms expires.`,
      },
      {
        name: "release",
        summary: "Release a script lease by id (idempotent)",
        positionals: "<lease-id>",
        options: [],
        description: `Releases the lease identified by <lease-id> and wakes waiting requests.
Idempotent: releasing an already-released or dead lease exits 0.`,
      },
    ],
    description: `Gives shell, PowerShell, Python and hand-run scripts access to the same
SQLite lease store the kernel uses (override path with FACTORY_LEASE_DB).
--gate and --semaphore are optional ways to name what a lease holds; pass at
least one. Run \`factory lease <sub> --help\` for subcommand details.`,
  },
];
