import fs from "node:fs";
import path from "node:path";

/**
 * A `bun` stand-in for the tests gate runner: the first logged call answers
 * red (one failing `fails` case in fake.test.ts), later calls green. SHIM_RETRY_RED
 * keeps every call red; SHIM_CRASH exits red without writing a JUnit report.
 */
export function writeBunShim(dir: string): void {
  const shim = path.join(dir, "bun");
  fs.writeFileSync(
    shim,
    `#!/bin/sh
outfile=""
for arg in "$@"; do
  case "$arg" in
    --reporter-outfile=*) outfile="\${arg#--reporter-outfile=}" ;;
  esac
done
printf '%s\\n' "$*" >> "$SHIM_LOG"
if [ -n "$SHIM_CRASH" ]; then exit 1; fi
if [ "$(wc -l < "$SHIM_LOG")" -eq 1 ] || [ -n "$SHIM_RETRY_RED" ]; then
  failures=1
  failure='<failure message="boom">boom</failure>'
  status=1
else
  failures=0
  failure=''
  status=0
fi
printf '<?xml version="1.0" encoding="UTF-8"?>\\n<testsuites>\\n  <testsuite name="fake.test.ts" file="fake.test.ts" tests="1" failures="%s">\\n    <testcase name="fails" file="fake.test.ts">%s</testcase>\\n  </testsuite>\\n</testsuites>\\n' "$failures" "$failure" > "$outfile"
exit "$status"
`,
    { mode: 0o755 },
  );
}
