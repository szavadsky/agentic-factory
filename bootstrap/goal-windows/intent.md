# Goal — the factory runs natively on Windows (minimum dogfood)

## Intent

`INTENT.md` at the repository root binds, whole — including `[[MultiOS]]`,
which now names native Windows alongside Linux and macOS. This goal makes
that line true for the launch path, nothing more: the factory operates on
native Windows (no WSL) the way it does on Linux, running
`bootstrap/run/windows.yaml` from this checkout.

Out of scope: sandboxing on Windows (the run config carries none, and the
kernel must refuse one with a clear finding), macOS/Linux behavior changes
except what the shared seam needs, and any new harness or model.

## How to judge

Read the intent against the code and against how the run behaves — records,
summaries, session transcripts. The operator bootstrap (the `windows.ts` OS
driver, the Windows run config, the acpx/pi/agy machine setup) is suspect
code like any other: verify it, keep what holds, fix what does not. Spikes
that reproduce a Windows-only failure are legitimate work.

## Particular to this goal

- The factory is editing itself. It runs from this checkout; every task
  keeps `bun run typecheck` green. No task weakens a scenario to get there:
  a test that cannot hold on Windows is fixed, split per platform with a
  recorded reason, or moved out of the fast tier by the documented
  gate-tier procedure — never silently dropped.
- One iteration per launch. Implementers and reviewers are cheap models
  (deepseek, muse-spark, free deepseek, hydrogen); the architect stays on
  opus. Size tasks for them.
- Machine setup this goal may assume (already in place): `acpx` on PATH,
  the `pi.cmd` shim beside `pi.exe`, the `agy` custom agent in
  `~/.acpx/config.json`, the OpenRouter price cache. Anything else the
  launch needs must surface as a preflight finding, not tribal knowledge.
- Small is a requirement. A new schema, launch type, retry counter or
  config knob carries one line of justification in the plan.

## Done when

1. `factory run --goal windows-compat --run-config bootstrap/run/windows.yaml
   --iterations 1` launches on native Windows: preflight passes (models,
   effort, fallbacks, binaries, roots, base gates) with no override flags.
2. A trivial goal completes end to end on native Windows (exit 0, goal
   DONE): dispatch, turns on each configured harness, gates, merge.
3. Every fast-tier gate executes on Windows and judges correctly: a green
   tree reads green, and each gate's red is demonstrated or cited from a
   run, not reasoned.
4. The fast suite passes on native Windows, or every remaining failure is
   a tracked task or an architect-accepted debt with evidence in records.
