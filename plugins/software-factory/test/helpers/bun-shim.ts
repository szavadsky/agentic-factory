import fs from "node:fs";
import path from "node:path";
import { writeStubExecutable } from "./stub-exe.js";

/**
 * A `bun` stand-in for the tests gate runner: the first logged call times out
 * (one `fails` case in fake.test.ts), later calls green. SHIM_RETRY_RED
 * keeps every call red; SHIM_CRASH exits red without writing a JUnit report.
 * `SHIM_LINGER` appends the pid of a background process the shim leaves running
 * (`TERM/INT`-ignoring on POSIX, detached on Windows), `SHIM_OVERLAP` receives
 * any earlier `SHIM_LINGER` pid still alive when the next call starts, and
 * `SHIM_HOLD` keeps the shim running so a signal test can catch it mid-run.
 * On POSIX, `SHIM_SETSID` makes the `SHIM_LINGER` process start in a new
 * session (via `setsid`) instead of the default signal-ignoring loop.
 *
 * On Windows the shim is the portable stub helper's runner, named `bun.exe`:
 * an extensionless `#!/bin/sh` file is not spawnable there. On POSIX it stays
 * the `sh` script below with the executable bit.
 */
export function writeBunShim(dir: string): void {
  if (process.platform === "win32") {
    writeStubExecutable(dir, "bun", WINDOWS_SHIM.join("\n"));
    return;
  }
  fs.writeFileSync(
    path.join(dir, "bun"),
    `#!/bin/sh
outfile=""
for arg in "$@"; do
  case "$arg" in
    --reporter-outfile=*) outfile="\${arg#--reporter-outfile=}" ;;
  esac
done
printf '%s\\n' "$*" >> "$SHIM_LOG"
if [ -n "$SHIM_OVERLAP" ] && [ -n "$SHIM_LINGER" ] && [ -f "$SHIM_LINGER" ]; then
  while IFS= read -r pid; do
    if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
      printf '%s\\n' "$pid" >> "$SHIM_OVERLAP"
    fi
  done < "$SHIM_LINGER"
fi
if [ -n "$SHIM_CRASH" ]; then exit 1; fi
if [ "$(wc -l < "$SHIM_LOG")" -eq 1 ] || [ -n "$SHIM_RETRY_RED" ]; then
  failures=1
  failure='<failure type="TimeoutError" message="test timed out">test timed out</failure>'
  status=1
else
  failures=0
  failure=''
  status=0
fi
printf '<?xml version="1.0" encoding="UTF-8"?>\\n<testsuites>\\n  <testsuite name="fake.test.ts" file="fake.test.ts" tests="1" failures="%s">\\n    <testcase name="fails" file="fake.test.ts">%s</testcase>\\n  </testsuite>\\n</testsuites>\\n' "$failures" "$failure" > "$outfile"
if [ -n "$SHIM_LINGER" ]; then
  if [ -n "$SHIM_SETSID" ]; then
    before=0
    if [ -f "$SHIM_LINGER" ]; then
      before=$(wc -l < "$SHIM_LINGER")
    fi
    perl -MPOSIX -e 'POSIX::setsid(); exec @ARGV' sh -c 'printf "%s\\n" "$$" >> "$SHIM_LINGER"; exec sleep 300' </dev/null >/dev/null 2>&1 &
    tries=0
    while [ "$tries" -lt 500 ]; do
      if [ -f "$SHIM_LINGER" ] && [ "$(wc -l < "$SHIM_LINGER")" -gt "$before" ]; then
        break
      fi
      tries=$((tries + 1))
      sleep 0.01
    done
  else
    sh -c 'trap "" INT TERM; while :; do sleep 1; done' </dev/null >/dev/null 2>&1 &
    printf '%s\\n' "$!" >> "$SHIM_LINGER"
  fi
fi
if [ -n "$SHIM_HOLD" ]; then
  sleep 5
fi
exit "$status"
`,
    { mode: 0o755 },
  );
}

/** The Windows shim body: the same contract, run in-process by the stub runner. */
const WINDOWS_SHIM = [
  'import fs from "node:fs";',
  "const args = process.argv.slice(2);",
  'const prefix = "--reporter-outfile=";',
  'const outfile = args.find((arg) => arg.startsWith(prefix))?.slice(prefix.length) ?? "";',
  'const log = process.env.SHIM_LOG ?? "";',
  'fs.appendFileSync(log, args.join(" ") + "\\n");',
  "const linger = process.env.SHIM_LINGER ?? '';",
  "const overlap = process.env.SHIM_OVERLAP ?? '';",
  "if (linger && overlap && fs.existsSync(linger)) {",
  '  for (const line of fs.readFileSync(linger, "utf8").split(/\\r?\\n/)) {',
  "    const pid = Number(line);",
  "    if (!Number.isInteger(pid) || pid <= 0) continue;",
  '    try { process.kill(pid, 0); fs.appendFileSync(overlap, pid + "\\n"); } catch {}',
  "  }",
  "}",
  "if (process.env.SHIM_CRASH) process.exit(1);",
  'const calls = fs.readFileSync(log, "utf8").split("\\n").filter((line) => line !== "").length;',
  "const red = calls === 1 || process.env.SHIM_RETRY_RED !== undefined;",
  "const status = red ? 1 : 0;",
  `const failure = red ? '<failure type="TimeoutError" message="test timed out">test timed out</failure>' : "";`,
  "const xml = [",
  `  '<?xml version="1.0" encoding="UTF-8"?>',`,
  `  "<testsuites>",`,
  `  '  <testsuite name="fake.test.ts" file="fake.test.ts" tests="1" failures="' + status + '">',`,
  `  '    <testcase name="fails" file="fake.test.ts">' + failure + "</testcase>",`,
  `  "  </testsuite>",`,
  `  "</testsuites>",`,
  `  "",`,
  `].join("\\n");`,
  "fs.writeFileSync(outfile, xml);",
  "if (process.env.SHIM_LINGER) {",
  "  const child = Bun.spawn(",
  '    ["ping", "-n", "3600", "127.0.0.1"],',
  '    { stdin: "ignore", stdout: "ignore", stderr: "ignore", windowsHide: true, detached: true },',
  "  );",
  "  child.unref();",
  `  fs.appendFileSync(process.env.SHIM_LINGER, child.pid + "\\n");`,
  "}",
  "if (process.env.SHIM_HOLD) await Bun.sleep(5000);",
  "process.exit(red ? 1 : 0);",
];
