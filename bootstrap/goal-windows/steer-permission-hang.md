# Steer: unanswered permission prompt stalls then kills opencode turns

## Observed

Launch of 20:19Z ended `stop=infra`: 3 QA turns crashed with bare
`exit 1, signal none`, zero usage, mid-thought transcripts (e.g. record
`00252-i4-dir-links-qa-r1`, transcript frozen at "Let me write the
outcome" after 936KB).

The transcript carries 4 `session/request_permission` frames; 3 were
answered `outcome: selected/once`, the 4th (a `cd
plugins/software-factory` node-script tool) never was. The opencode
server log shows `message=asking ... permission=external_directory` for
a read reaching outside the task worktree into the goal's `artifacts/`.
Each turn died ~6-8 min after its last frame.

Operator added `options.args: [--approve-all]` to the opencode harness
(`bootstrap/run/windows.yaml`), mirroring agy and claude-code. Open on
merits: whether blanket approval is the right standing rule for opencode
turns (a QA turn reaching out of its worktree, and attempting a node
write, may deserve a narrower policy or staged inputs instead), and why
acpx surfaces the stall as an empty `exit 1` rather than the unanswered
permission. Evidence above; no fix prescribed.
