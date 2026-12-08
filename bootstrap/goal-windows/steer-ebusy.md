# Steer: acpx temp/worktree cleanup locks on Windows (EBUSY)

## Observed

Every acpx canary leg passes its turns but the process exits 1 from the
cleanup in `finally`:

- `canary opencode/opencode/deepseek-v4.1-flash-free: pass` then
  `Error: EBUSY: resource busy or locked, rm '...\Temp\factory-canary-TA2tv4'`
- Same shape for `opencode/opencode-go/deepseek-v4.1-flash`,
  `agy/gemini-4-hydrogen`, `pi/opencode-go/muse-spark-1.3-contributor`,
  `pi/opencode-go/deepseek-v4.1-flash`, `claude-code/opus`.
- All four omp legs (`opencode-go/*`, `anthropic/*`) pass with exit 0 —
  no daemon outlives the turn there.

Minutes after the probes, `tasklist` still showed `opencode.exe`,
`agy.exe` x2, `claude.exe` x2 and `acpx.exe` alive; some temp dirs became
deletable (owner ttl 300s expired), others stayed locked (os error 32).

## Why it matters to this goal

`removeWorktree` (`kernel/worktree/sweep.ts`) ends with an unconditional
`fs.rmSync(wt, { recursive: true, force: true })`, and `launch-goal.ts`
sweeps after the result is computed but before it returns — an EBUSY there
would flip a successful iteration's exit code and leave trees behind (the
next launch's startup sweep would clear them, owners dead by then).

What to do about it is yours (retry/backoff, session close, owner ttl,
separate teardown step, …). Evidence above; no fix prescribed.
