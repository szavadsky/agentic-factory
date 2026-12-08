# Steer: effort-`set` without `--model` crashes opencode turns (infra stop)

## Observed

Launch of 04:56Z ended `stop=infra`: 5 QA turns crashed identically:

`exit 1, signal none: -32602 Invalid params: effort not found: max RUNTIME`

(all `alias: qa` = opencode harness, `opencode-go/deepseek-v4.1-flash`,
`effort: max`; e.g. record `00234-i3-turn-liveness-impl-qa-r1`). No other
alias combines the opencode harness with an effort, so only QA hit it.

Reproduced by hand on this host:

- `acpx opencode sessions new -s effort-probe3` then
  `acpx opencode -s effort-probe3 set effort max` →
  `Invalid params: effort not found: max (ACP -32602)`.
- The same `set` WITH a global `--model opencode-go/deepseek-v4.1-flash`
  answers `config set: effort=max`.

The factory's effort step (`applyEffort`) issues the model-less shape, and
the opencode agent only knows effort options in a model context. This
Windows box's `opencode.jsonc` is empty (no default model), so nothing
masks it; a box with a default model would never see the crash. Preflight
validated `max` (against thinking levels, not a real `set`), and canary
never sets effort, so neither caught it. `pi -s ... set thought_level
xhigh` without `--model` works, so pi legs are unaffected.

Operator unblocked by dropping effort on the QA alias
(`bootstrap/run/windows.yaml`, "restore max with it" comment). What to do
about the kernel path — pass `--model` on the effort `set`, make canary
probe configured efforts, teach preflight a real `set`, or something else —
is yours. Evidence above; no fix prescribed.
