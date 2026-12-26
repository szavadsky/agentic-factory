# Acpx harness behaviour, verified by probe

Adapter details the acpx layer depends on, recorded once and kept out of
source comments so the code carries no real harness names. Probe date
2026-11-13; see `bootstrap/context/acpx-probe.md` §4–§5 and
`bootstrap/context/compaction-probe.md` §0.

- Agent filesystem and workspace (probe 2026-12-21, acpx 0.27.1):
  - acpx's client fs callbacks (`FileSystemHandlers`) are rooted at the turn
    cwd: `resolvePathWithinRoot` rejects `fs/read_text_file` and
    `fs/write_text_file` paths outside it; a missing file becomes ACP `-32002
    Resource not found` returned to the agent (a tool error, not a turn
    failure).
  - `session/new`, `session/resume` and `session/load` do not forward ACP
    `additionalDirectories`: acpx sends only `cwd`, `mcpServers` and `_meta`
    (it reads `additionalDirectories` only from `session/list` responses), and
    has no CLI or config knob for them.
  - agy's native `view_file` and client-fs tools stay cwd-only (its workspace
    roots are cwd, gemini home and skills). With `--approve-all`, acpx
    auto-approves permission asks and shell `run_command` reads task/context
    files and writes the outcome outside cwd; a wire canary passes through that
    shell fallback.
  - Read/write reach therefore differs by path: client-fs
    `read_text_file`/`write_text_file` stop at the cwd subtree, while shell
    commands started in cwd can reference outside paths subject to the
    permission mode and OS sandbox.

- Usage totals: pi's prompt result carries no usage, so its configured
  `/session` slash command is the only source. The reply is human text
  (`Tokens: in 2403, out 87, cache read 1216, cache write 0, total 3706`),
  session-cumulative; output already includes reasoning, so it stays in
  `out` and `reasoningOut` stays zero. The command reuses the session and
  never spends a model turn.
- Compaction: `/compact` is an adapter command, not a model prompt,
  verified on pi, codex, opencode and claude-code. agy forwards the text
  to the model and compacts nothing, so `compact: true` is refused there.
  A small pi session answers `{"code":-32603,"message":"Internal error",
  "data":{"details":"pi compact failed: Nothing to compact …"}}`, exit 1;
  a larger one succeeds with `stopReason: "end_turn"`.
- Thought counting: codex and agy count thought inside output; opencode
  counts it on top and reports `totalTokens` = input + output + reasoning
  + cache read/write. That total is the only field separating the two
  shapes; without it the codex/agy shape is assumed, so misreading moves
  tokens between `out` and `reasoningOut`.
- Cost: ACP `usage_update.cost` is the session-cumulative USD figure
  (opencode reads it from `session.get().cost`), not the turn's spend.
  Only `USD` entries are dollar amounts.

Each new harness joins this list by probing behaviour, never by name
matching in code; the run config declares `compact`, `usage.command`,
`usage.fields` and effort splits per entry.

- Model switch on resume: `resumeAcrossModels` (default true) lets a turn on
  model B resume the session model A left on the same agent. No probe has yet
  found a loaded session that refuses a model switch, so no entry sets it
  `false`; set it `false` on the first agent that does, and a switch there
  logs a de-novo start.
- Adapter binaries: acpx's built-in claude and codex agents resolve their
  adapter packages only beside acpx itself and otherwise spawn `npm exec`
  (slow, probe 2026-12-21), and the built-in pi route pins an adapter with
  no effort above xhigh. The run configs bind the plugin-installed claude
  and codex adapters, and pi's (`pi-acp`) on Windows, through the `raw: true`
  route: `--agent` on Linux/macOS, a factory-owned acpx home on Windows. A bare
  raw agent name resolves on PATH then in the plugin's `node_modules/.bin`.
- Windows (probe 2026-12-26, acpx 0.23.0):
  - acpx (0.23.0 through 0.27.4) refuses a raw `--agent "<command>"` string
    on Windows and reads argv agents only from its home's `.acpx/config.json`.
    A `raw: true` entry therefore runs from a factory-owned acpx home,
    `~/.local/share/factory/acpx-homes/<hash>`, one per agent command. Its
    config holds the user's own acpx config plus that one agent; the user's
    `~/.acpx` and the task worktree are never written. A small launcher
    restores the user's real `USERPROFILE` for the agent. Code:
    `plugins/software-factory/src/harness/acpx/raw-route.ts`,
    `raw-launcher.ts`, `retention-homes.ts`.
  - Launch-time cleanup prunes these homes' session stores with the same
    `sessions.acpxRetentionHours` and removes an unused home.
  - A command acpx itself runs for an agent (ACP `terminal/create`) sees the
    factory-owned home as `USERPROFILE`; opencode, pi, claude-code and agy
    made no such call in about 700 tool calls on 2026-12-26.
  - Verified through the factory adapter on Windows (probe, turn with a file
    write, resumed turn, abort, turn after abort): opencode
    (`agent: opencode acp`), pi (`agent: pi-acp`) and claude-code
    (`agent: claude-agent-acp`), all `raw: true`. agy (`agent: agy acp`,
    `raw: true`, effort config id `thought_level`) was probed, and a
    documentation turn ran on it. codex was not run on Windows.
  - acpx's built-in pi route pins an adapter that offers no effort above
    xhigh; the `pi-acp` package the plugin installs asks pi for its real
    levels.
  - acpx's built-in agy route needs a server binary with no Windows build;
    agy's own `acp` subcommand serves ACP.
  - claude-code lists model aliases: use `sonnet`, not a dated id the adapter
    does not list, because pre-flight refuses an unlisted model. The adapter's
    own CLI can lag the account's models; `CLAUDE_CODE_EXECUTABLE` in the
    entry's `options.env` names the installed one and must be the native
    `.exe`.
  - Windows has no signal that asks acpx to cancel, so an aborted or timed
    out prompt runs acpx's own `cancel` first, for at most 5 s, then kills
    the process. Agents recorded `cancelled` 1.7 to 3.9 s after the abort.
    Code: `turn/cancel.ts`.
  - Setup and probe commands get 300 s on Windows (120 s elsewhere), and at
    most two acpx probes run at once there.
  - Gates run in Git for Windows' `sh.exe`, found from `git.exe` on PATH;
    nothing has to be added to PATH.
