export function report(
  cases: Array<[string, string, (boolean | "timeout")?, boolean?]>,
): string {
  const suites = cases.map(([file, name, fail, skip]) => {
    const body = skip
      ? "<skipped />"
      : fail === "timeout"
        ? '<failure type="TimeoutError" message="test timed out">test timed out</failure>'
        : fail
          ? '<failure message="boom">boom</failure>'
          : "";
    return `  <testsuite name="${file}" file="${file}"><testcase name="${name}" file="${file}">${body}</testcase></testsuite>`;
  });
  return `<?xml version="1.0" encoding="UTF-8"?>\n<testsuites>\n${suites.join("\n")}\n</testsuites>\n`;
}
