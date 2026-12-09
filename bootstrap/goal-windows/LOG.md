# windows-compat stream log (Windows dogfood; machine-local runs)

## 2026-12-08 — bootstrap + i1-i2: plan, wedges, tool kills

Operator bootstrap: `windows.ts` OS driver (CIM table, taskkill trees, Git
sh, sandbox refused), `bootstrap/run/windows.yaml` (claude-code/omp opus,
1x max sonnet escalation, Go muse-max + deepseek on omp/pi/opencode, free
deepseek on opencode only, agy hydrogen implementer), minimum goal intent.
Machine setup: acpx on PATH, pi.cmd shim (pi-acp spawns `pi.cmd`),
custom `agy` argv agent in ~/.acpx/config.json, OpenRouter price cache
(dotted Claude rows). All 10 legs canary-pass (turns; acpx temp cleanup
EBUSY steered, architect root-confirmed: no env markers on Windows).
CI broke twice on bootstrap (biome format; staged fixture repos missing
windows.ts) — fixed in side worktree, green since.

i1: architect plan (11 tasks, 424 fast-suite failures in 6 buckets) $5.76.
Two operator kills, both recovered cleanly (lock takeover +
interrupted-record close, steered as positive evidence): tool-timeout
SIGKILL mid-planreturn; hung-turn kill that also took my own tool
supervisor (never `taskkill /T` near infrastructure again). Free-tier
wedge (zero bytes 2h, twice) + post-external-kill turn hang steered;
`turn-hang-spike` tasked.

## 2026-12-08 — i3: dispatch, parks, first landing

27 tasks. Free wedge recurred; abort tier + omp fallback resolved it
(steered: abort kills resolve, only external kills hang). Runaway
`find /` in a pi decide turn burned 2h; operator killed the leaf PID,
turn completed (steered). Circular park (gitattributes-lf ↔
repo-path-output lint) routed to PM/architect; resolved by reorder.
`gitattributes-lf` LANDED (f948a840) — first merge.

## 2026-12-08 — i3/i4: QA crash, permission hang, 3 merges

QA (opencode/Go-deepseek/max) crashed 5x: `-32602 effort not found: max`
— factory sets effort without `--model`, model-less opencode sessions
reject it (reproduced by hand; pi unaffected). Operator dropped QA
effort (config), steered kernel gap, relaunched. Next launch ended
`stop=infra` on 3 more QA crashes: 4th permission prompt unanswered →
stall → bare `exit 1`. Operator added `--approve-all` to opencode
(mirroring agy/claude-code), steered. `gate-tmp-isolation` (cee80034)
and `posix-fixtures` (5d1180b5) LANDED. Goal branch pushed each time.

## 2026-12-08 — i5: landed to main, iteration-limit

3 merges (gitattributes-lf, gate-tmp-isolation, posix-fixtures) merged to
main as 8905a1d5 (12 files, .gitattributes `* text=auto eol=lf` live).
25 pending, 0 parks, 10 open debts. Launch exited 3 (iteration-limit),
the normal ending. Dogfood continues.

## 2026-12-09 — i6: 3 more merges, infra stop on known crashes
Landed dir-links (junctions), lint-separator (real-names fix),
windows-run-legs (QA/digest/intent chains end on omp; rotation drops
separate). Launch ended stop=infra: 1x ENAMETOOLONG (36KB prompt vs 32K
argv cap — prompt-stdin fix pending, steered with repro), 2x agent
disconnects + 1 timeout (transient acpx class, exit-spike owns it).
Free tier recovered; abort→fallback verified twice. No new gaps.
