/** Usage text, one page per command. */

export const ROOT_USAGE = `
software-factory

Commands:
  init                     Create the repo config, goal directory and intent
  run                      Run bounded iterations of one goal
  canary                   Probe one harness/model combination with the canary turns
  status                   Show derived state, parked causes and the last summary
  stats                    Report turns, tokens, cost and waste per goal
  clean                    Remove disposable worktrees, temp files and old session runs
  records                  Query the goal's records by step, role, cause or iteration
  steer                    Drop a steering file into the goal inbox
  validate                 Validate one schema-enforced file with the gate's validators
  schemas                  Write every kernel schema as JSON Schema
  variables                Render prompts/VARIABLES.md from the typed descriptor
  prompts                  Render every prompt for the loaded config (--dry-run)

Options:
  --repo <path>            Repository root (defaults to the current directory)
  --goal <name>            Goal directory name under the repo's artifact root
  --out <path>             Output directory for \`schemas\` and \`prompts\`, file for \`variables\`
  --dry-run                Render without launching a turn (for \`prompts\`)
  --json                   Print the machine-readable form where a command has one
  --yaml                   Print the status snapshot as YAML (for \`status\`)
  --log-level <level>      Lowest printed level: debug, info (default), warn, error, silent
  --help, -h               Show this help message
  --version, -v            Show version
`;

const INIT_USAGE = `
factory init --repo <path> --goal <name> [--intent <file>]

Writes .factory/repo.yaml when it is missing, creates the goal directory and
copies --intent into <goal>/intent.md. Without --intent a short template is
written. An existing intent is never overwritten.
`;

const RUN_USAGE = `
factory run --repo <path> --goal <name> [--iterations N] [--run-config <path>]
            [--pin-gate-override <reason>]

Loads the three config layers, runs pre-flight (models, effort, fallbacks,
binaries, roots, base gates), takes the goal lock, recovers interrupted records
and stale worktrees, then alternates one architect boundary with task dispatch.
Launching from a pin requires its gate.yaml to record an all-pass gate;
--pin-gate-override <reason> launches a missing or red pin and records the
reason in the run's records.
State is derived from <artifactRoot>/<goal>/{tasks,records}; there is no state
file. Exit: 0 done, 1 failure, 2 blocked, 3 iteration limit, 130/143 signal.
`;

const CANARY_USAGE = `
factory canary <harness/model> [--bigger] [--run-config <path>]

Probes one \`<harness>/<model>\` combination through the same harness
factory a \`run\` launch uses: a trivial prompt, a standalone task, and
with \`--bigger\` the bigger architect leg. The bare token \`bigger\` after
the combination selects the same leg; any other trailing token is refused.
The turns run in an isolated temp directory and never touch a goal checkout
or artifact.
\`--run-config <path>\` names the run config whose harnesses and session
policy the probe uses. Exit: 0 pass, 1 fail.
`;

const STATUS_USAGE = `
factory status --repo <path> --goal <name> [--json | --yaml]

Prints the state derived from task files and records, every parked cause, and
the path of the last iteration summary. --json prints status.json, the kernel's
machine-readable snapshot written after each agent launch and finish; --yaml
prints the same snapshot as YAML. status.schema.json, written by \`schemas\`,
is the snapshot's published schema.
`;

const STATS_USAGE = `
factory stats --repo <path> [--goal <name>] [--json]

Reports turns, tokens, harness and list cost, unpriced turns and wasted turns
per goal. Without --goal every goal under the repo's artifact root gets a row.
--json prints the rows as JSON.
`;

const CLEAN_USAGE = `
factory clean --repo <path> --goal <name> [--run-config <path>]

Removes this goal's disposable worktrees (merged, finished and cancelled tasks,
and the merge scratch), files the atomic writers left under its artifact folder,
and session runs past run.sessions.keepRuns. Parked and unmerged worktrees stay,
as does a worktree with uncommitted work. Refuses while the goal is running.
`;

const RECORDS_USAGE = `
factory records --repo <path> --goal <name> [--step <id>] [--role <role>]
                [--cause <kind>] [--iteration <n>] [--json]

Prints the goal's append-only step records in append order, including a turn
that started but has not ended. --step filters by step id, --role by the prompt
the step ran as, --cause by the typed cause kind and --iteration by iteration.
Output is YAML; --json prints a JSON array. Exit: 0 printed, 1 error.
`;

const STEER_USAGE = `
factory steer --repo <path> --goal <name> <file | ->

Atomically drops the file (or stdin) into mailbox/inbox. The architect reads it
at the next iteration boundary and answers in mailbox/outbox. A leading
\`urgent: true\` frontmatter block ends the current iteration early instead.
`;

const VALIDATE_USAGE = `
factory validate [--step <id>] [--run-config <file>] [<file>]

Validates one schema-enforced file with the same validators as the
schema-validation gate: tasks/*.md (with its directory's dependency graph and
flow existence against the merged process config), class.yaml, outcome.yaml,
mailbox/holds/*.yaml, repo.yaml, run.yaml, process.yaml and infra.yaml. A repo,
process or run file also gets the non-model pre-flight checks — required
aliases and chains, unregistered alias, fallback harnesses, quota pools, task
types and trivial-flow follow-ups, portability edges, configured executables,
writable roots outside the repo — without launching a harness or probing a
model. --run-config <file> names a run config explicitly, including a file not
named run.yaml, and is the validated file when no positional file is given.
--step names the flow step an outcome is given for and overrides the step in
the sibling started.yaml; a standalone outcome without either gets
step-independent checks only. Exit: 0 valid, 1 invalid or unknown kind.
`;

const VARIABLES_USAGE = `
factory variables --out <file>

Renders the prompt-variable reference from the kernel's typed descriptor and
writes it to <file>: one line per variable, no padded columns. The prompt tests
compare the written file with the render and fail when they differ, so a
variable change is one descriptor line plus this render. Exit: 0 written.
`;

const PROMPTS_USAGE = `
factory prompts --dry-run [--repo <path>] [--run-config <path>] [--out <dir>]

Renders every prompt the loaded config names, one \`<name>.md\` file per
render under --out; without --out the renders go to stdout. Exit: 0 written,
1 error.
`;

const SCHEMAS_USAGE = `
factory schemas --out <dir>

Writes every kernel file schema as JSON Schema, one <name>.schema.json per
artifact: task, outcome, qa, hold, class, infra, repo, run, process, gate,
status and record. Creates the directory. Editors and the artifact LSP
consume these files; the record schema is the shape factory records prints.
Exit: 0 written, 1 error.
`;

export function usageFor(command: string | undefined): string {
  if (command === "init") return INIT_USAGE;
  if (command === "run") return RUN_USAGE;
  if (command === "canary") return CANARY_USAGE;
  if (command === "status") return STATUS_USAGE;
  if (command === "stats") return STATS_USAGE;
  if (command === "clean") return CLEAN_USAGE;
  if (command === "records") return RECORDS_USAGE;
  if (command === "steer") return STEER_USAGE;
  if (command === "validate") return VALIDATE_USAGE;
  if (command === "schemas") return SCHEMAS_USAGE;
  if (command === "variables") return VARIABLES_USAGE;
  if (command === "prompts") return PROMPTS_USAGE;
  return ROOT_USAGE;
}
