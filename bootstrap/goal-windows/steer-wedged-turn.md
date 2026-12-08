# Steer: silent-hung acpx turn never falls back; kernel ignores external kill

## Observed

Plancheck turn `00010-i2-plancheck-r1` (`opencode/deepseek-v4.1-flash-free`,
started 2026-12-08T02:56:19Z, `noProgressMs` 20m, `abortMs` 4h) produced
zero assistant bytes in 1h53m:

- Factory transcript `.../acpx/opencode/transcripts/opencode-31a36a2e-....ndjson`
  frozen at 35,842 bytes since 02:56:37Z (prompt only).
- `~/.local/share/opencode/opencode.db` session `ses_dac6b4c3`: user message
  plus an empty assistant shell at 02:56:37Z, `time_updated` frozen at
  02:56:38Z, 1 part total. The opencode server process was alive and idle.
- The 20m no-progress tier never fired visibly; nothing in the run log but
  heartbeats. Abort tier would have ended the turn at 06:56Z.

Operator killed the acpx CLI (`taskkill /PID 38720 /T /F`, ~04:49Z) to force
the turn to infra so the configured fallback (`omp/deepseek-v4.1-flash`,
`max`) would run. What followed, over 6+ minutes:

- No turn end, no fallback spawn, no new record, transcript untouched.
- Heartbeats continued; factory process idle (no CPU); no acpx/omp children.
- A control experiment proves `taskkill /T /F` on a detached piped child
  delivers `exit`+`close` promptly under bun on Windows, so the missing
  reaction is not a node quirk.

Operator then killed the run and relaunched (recovery expected to close
00010 as crash, as it did for the earlier kill). What to do about the
silent hang, the untriggered no-progress tier, and the post-kill silence
is yours. Evidence above; no fix prescribed.
