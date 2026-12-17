/** The CLI's one definition table: options, commands and the flags each takes. */

import { isLogLevel } from "../../core/logger.js";

import type {
  BooleanOptionSpec,
  CommandSpec,
  OptionSpec,
  ValueOptionSpec,
} from "./types.js";

function parsePositive(
  flag: string,
  value: string,
  kind: "integer" | "number",
): number {
  const n = Number(value);
  const valid = kind === "integer" ? Number.isInteger(n) : Number.isFinite(n);
  if (!valid || n <= 0) {
    throw new Error(`${flag} requires a positive ${kind}, got "${value}"`);
  }
  return n;
}

function parseOnInfra(value: string): "stop" | "wait-and-retry" {
  if (value === "stop" || value === "wait-and-retry") return value;
  throw new Error(
    `--on-infra must be "stop" or "wait-and-retry", got "${value}"`,
  );
}

const repo: ValueOptionSpec = {
  type: "string",
  flag: "--repo",
  value: "<path>",
  description:
    "Repository or workspace root (defaults to the current directory)",
  global: true,
  apply: (result, value) => {
    if (!value) throw new Error("--repo requires a path");
    result.repo = value;
  },
};

const goal: ValueOptionSpec = {
  type: "string",
  flag: "--goal",
  value: "<name>",
  description: "Goal directory name under the repo's artifact root",
  global: true,
  apply: (result, value) => {
    if (!value) throw new Error("--goal requires a name");
    result.goal = value;
  },
};

const iterations: ValueOptionSpec = {
  type: "string",
  flag: "--iterations",
  value: "N",
  description: "Iterations this run may take (overrides the run config limit)",
  apply: (result, value) => {
    result.iterations = parsePositive("--iterations", value, "integer");
  },
};

const planCheckRounds: ValueOptionSpec = {
  type: "string",
  flag: "--plan-check-rounds",
  value: "N",
  description: "Plan-check rounds per plan (overrides the run config limit)",
  apply: (result, value) => {
    result.planCheckRounds = parsePositive(
      "--plan-check-rounds",
      value,
      "integer",
    );
  },
};

const wallMinutes: ValueOptionSpec = {
  type: "string",
  flag: "--wall-minutes",
  value: "M",
  description: "Launch wall-clock limit in minutes (overrides the run config)",
  apply: (result, value) => {
    result.wallMinutes = parsePositive("--wall-minutes", value, "number");
  },
};

const usd: ValueOptionSpec = {
  type: "string",
  flag: "--usd",
  value: "N",
  description: "Launch spend limit in dollars (overrides the run config)",
  apply: (result, value) => {
    result.usd = parsePositive("--usd", value, "number");
  },
};

const subscriptionUse: ValueOptionSpec = {
  type: "string",
  flag: "--subscription-use",
  value: "N",
  description: "Launches against subscription pools (overrides the run config)",
  apply: (result, value) => {
    result.subscriptionUse = parsePositive(
      "--subscription-use",
      value,
      "integer",
    );
  },
};

const onInfra: ValueOptionSpec = {
  type: "string",
  flag: "--on-infra",
  value: "stop|wait-and-retry",
  description: "Infrastructure stop handling (overrides the run config)",
  apply: (result, value) => {
    result.onInfra = parseOnInfra(value);
  },
};

const stopFile: ValueOptionSpec = {
  type: "string",
  flag: "--stop-file",
  value: "<path>",
  description: "Stop file that halts new launches (default <goal>/STOP)",
  apply: (result, value) => {
    if (!value) throw new Error("--stop-file requires a path");
    result.stopFile = value;
  },
};

const iteration: ValueOptionSpec = {
  type: "string",
  flag: "--iteration",
  value: "<n>",
  description: "Iteration to list (`records`)",
  apply: (result, value) => {
    result.iteration = parsePositive("--iteration", value, "integer");
  },
};

const runConfig: ValueOptionSpec = {
  type: "string",
  flag: "--run-config",
  value: "<path>",
  description: "Run config file (defaults to .factory/run.yaml)",
  apply: (result, value) => {
    if (!value) throw new Error("--run-config requires a path");
    result.runConfig = value;
  },
};

const renderedRunConfig: ValueOptionSpec = {
  ...runConfig,
  description: "Rendered child run config the launch ran with (required)",
};

const policy: ValueOptionSpec = {
  type: "string",
  flag: "--policy",
  value: "<path>",
  description: "Rotation policy file",
  apply: (result, value) => {
    if (!value) throw new Error("--policy requires a path");
    result.policy = value;
  },
};

const journal: ValueOptionSpec = {
  type: "string",
  flag: "--journal",
  value: "<LOG.md>",
  description: "Rotation journal file (`rotate propose`, `render`, `record`)",
  apply: (result, value) => {
    if (!value) throw new Error("--journal requires a path");
    result.journal = value;
  },
};

const probe: BooleanOptionSpec = {
  type: "boolean",
  flag: "--probe",
  description:
    "Run pre-flight leg probes on the rendered config (`rotate render`)",
  apply: (result) => {
    result.probe = true;
  },
};

const launch: ValueOptionSpec = {
  type: "string",
  flag: "--launch",
  value: "<runId>",
  description: "Launch run id to record (`rotate record`)",
  apply: (result, value) => {
    if (!value) throw new Error("--launch requires a run id");
    result.launch = value;
  },
};

const dir: ValueOptionSpec = {
  type: "string",
  flag: "--dir",
  value: "<path>",
  description: "Target directory (`rotate fixture`)",
  apply: (result, value) => {
    if (!value) throw new Error("--dir requires a path");
    result.dir = value;
  },
};

const pinGateOverride: ValueOptionSpec = {
  type: "string",
  flag: "--pin-gate-override",
  value: "<reason>",
  description: "Launch from a missing or red pin and record the reason",
  apply: (result, value) => {
    if (!value.trim()) throw new Error("--pin-gate-override requires a reason");
    result.pinGateOverride = value.trim();
  },
};

const intent: ValueOptionSpec = {
  type: "string",
  flag: "--intent",
  value: "<file>",
  description: "Intent file copied into the goal (init)",
  apply: (result, value) => {
    if (!value) throw new Error("--intent requires a file");
    result.intent = value;
  },
};

const step: ValueOptionSpec = {
  type: "string",
  flag: "--step",
  value: "<id>",
  description: "Flow step an outcome is given for, or a `records` filter",
  apply: (result, value) => {
    if (!value) throw new Error("--step requires a step id");
    result.step = value;
  },
};

const role: ValueOptionSpec = {
  type: "string",
  flag: "--role",
  value: "<role>",
  description: "Current configured prompt role for the step (`records`)",
  apply: (result, value) => {
    if (!value.trim()) throw new Error("--role requires a role name");
    result.role = value;
  },
};

const cause: ValueOptionSpec = {
  type: "string",
  flag: "--cause",
  value: "<kind>",
  description: "Typed cause kind (`records`)",
  apply: (result, value) => {
    if (!value.trim()) throw new Error("--cause requires a cause kind");
    result.cause = value;
  },
};

const since: ValueOptionSpec = {
  type: "string",
  flag: "--since",
  value: "<seq|timestamp>",
  description:
    "Window bound for `since`: a record seq or ISO timestamp, included",
  apply: (result, value) => {
    if (!value.trim())
      throw new Error("--since requires a record seq or timestamp");
    result.since = value;
  },
};

const out: ValueOptionSpec = {
  type: "string",
  flag: "--out",
  value: "<path>",
  description: "Output directory for `schemas` and `prompts`",
  global: true,
  apply: (result, value) => {
    if (!value) throw new Error("--out requires a path");
    result.out = value;
  },
};

const yaml: BooleanOptionSpec = {
  type: "boolean",
  flag: "--yaml",
  description: "Print the status snapshot as YAML (for `status`)",
  global: true,
  apply: (result) => {
    result.yaml = true;
  },
};

const logLevel: ValueOptionSpec = {
  type: "string",
  flag: "--log-level",
  value: "<level>",
  description:
    "Lowest printed level: debug, info (default), warn, error, silent",
  global: true,
  apply: (result, value) => {
    if (!isLogLevel(value)) {
      throw new Error(
        `--log-level requires one of: debug, info, warn, error, silent (got "${value}")`,
      );
    }
    result.logLevel = value;
  },
};

const json: BooleanOptionSpec = {
  type: "boolean",
  flag: "--json",
  description: "Print the machine-readable form where a command has one",
  global: true,
  apply: (result) => {
    result.json = true;
  },
};

const dryRun: BooleanOptionSpec = {
  type: "boolean",
  flag: "--dry-run",
  description: "Render without launching a turn (for `prompts`)",
  global: true,
  apply: (result) => {
    result.dryRun = true;
  },
};

const offline: BooleanOptionSpec = {
  type: "boolean",
  flag: "--offline",
  description:
    "Never fetch prices; skip the model price check on a cold cache (for `validate`)",
  apply: (result) => {
    result.offline = true;
  },
};

const bigger: BooleanOptionSpec = {
  type: "boolean",
  flag: "--bigger",
  description: "Add the bigger architect leg (for `canary`)",
  apply: (result) => {
    result.bigger = true;
  },
};

const force: BooleanOptionSpec = {
  type: "boolean",
  flag: "--force",
  description: "Overwrite existing destination files (for `unpack`)",
  apply: (result) => {
    result.force = true;
  },
};

const promptsOnly: BooleanOptionSpec = {
  type: "boolean",
  flag: "--prompts-only",
  description: "Copy only the shipped prompts tree (for `unpack`)",
  apply: (result) => {
    result.promptsOnly = true;
  },
};

const configOnly: BooleanOptionSpec = {
  type: "boolean",
  flag: "--config-only",
  description: "Copy only the shipped process config (for `unpack`)",
  apply: (result) => {
    result.configOnly = true;
  },
};

const help: BooleanOptionSpec = {
  type: "boolean",
  flag: "--help",
  short: "h",
  description: "Show this help message",
  global: true,
  apply: (result) => {
    result.help = true;
  },
};

const version: BooleanOptionSpec = {
  type: "boolean",
  flag: "--version",
  short: "v",
  description: "Show version",
  global: true,
  apply: (result) => {
    result.version = true;
  },
};

/** Every CLI option; parsing and help both read this one table. */
export const OPTIONS: readonly OptionSpec[] = [
  repo,
  goal,
  iterations,
  planCheckRounds,
  wallMinutes,
  usd,
  subscriptionUse,
  onInfra,
  stopFile,
  iteration,
  runConfig,
  policy,
  journal,
  probe,
  launch,
  dir,
  pinGateOverride,
  intent,
  step,
  role,
  cause,
  since,
  out,
  yaml,
  logLevel,
  json,
  dryRun,
  offline,
  bigger,
  force,
  promptsOnly,
  configOnly,
  help,
  version,
];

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
      { option: pinGateOverride },
    ],
    description: `Loads the three config layers, runs pre-flight (models, effort, fallbacks,
binaries, roots, base gates), takes the goal lock, recovers interrupted records
and stale worktrees, then alternates one architect boundary with task dispatch.
Launch bounds (--iterations, --plan-check-rounds, --wall-minutes, --usd,
--subscription-use) and --on-infra default from the run config; creating the
stop file (default <goal>/STOP) halts new agentic launches gracefully.
Launching from a pin requires its gate.yaml to record an all-pass gate;
--pin-gate-override <reason> launches a missing or red pin and records the
reason in the run's records.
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
    summary: "Validate one schema-enforced file with the gate's validators",
    options: [
      { option: repo },
      { option: step },
      { option: runConfig, value: "<file>" },
      { option: policy, value: "<file>" },
      { option: offline },
    ],
    positionals: "[<file>]",
    description: `Validates one schema-enforced file with the same validators as the
schema-validation gate: tasks/*.md (with its directory's dependency graph and
flow existence against the merged process config), class.yaml, outcome.yaml, outcome/*.yaml,
mailbox/holds/*.yaml, repo.yaml, run.yaml, process.yaml, infra.yaml,
policy.yaml and rotation-policy.yaml. A repo, process or run file also gets the
non-model pre-flight checks — required aliases and chains, unregistered alias,
fallback harnesses, quota pools, task types and trivial-flow follow-ups,
portability edges, configured executables, writable roots outside the repo —
without launching a harness or probing a model. --run-config <file> names a run
config explicitly, including a file not named run.yaml, and is the validated
file when no positional file is given; --policy <file> does the same for a
rotation policy. A run file also has every routed model (aliases, fallback
tiers and the scouts model) matched against the OpenRouter price table: an id it
cannot price fails, and an empty price cache fetches once, failing with "price
table unavailable" if the fetch fails. --offline never fetches and downgrades
that cold-cache failure to a warning naming the skipped check.
--step names the flow step an outcome is given for and overrides the step in
the sibling started.yaml; a standalone outcome without either gets
step-independent checks only. Exit: 0 valid, 1 invalid or unknown kind.`,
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
      { option: out, value: "<dir>" },
    ],
    description: `Renders every prompt the loaded config names, one \`<name>.md\` file per
render under --out; without --out the renders go to stdout. Exit: 0 written,
1 error.`,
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
];
