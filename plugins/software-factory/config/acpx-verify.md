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
- Adapter binaries: acpx's built-in claude and codex agents resolve their adapter packages only beside acpx itself and otherwise spawn `npm exec` (slow, probe 2026-12-21); the run config binds the plugin-installed adapters through the raw `--agent` route, and a bare raw agent name resolves on PATH then in the plugin's `node_modules/.bin`.
