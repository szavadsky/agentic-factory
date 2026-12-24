/** Finding text for flat schema evaluation: `$.field: message`. */

interface IssueLike {
  code?: string;
  path?: readonly PropertyKey[];
  message?: string;
  keys?: readonly string[];
  errors?: readonly (readonly IssueLike[])[];
}

export function pathText(path: readonly PropertyKey[]): string {
  let text = "$";
  for (const part of path) {
    text += typeof part === "number" ? `[${part}]` : `.${String(part)}`;
  }
  return text;
}

function issueMessage(issue: IssueLike): string {
  const message = issue.message ?? issue.code ?? "invalid";
  return issue.code === "invalid_type" && message.includes("received undefined")
    ? "missing required field"
    : message;
}

/** Appends one finding per Zod issue, with paths relative to `base`. */
export function collectIssues(
  issues: readonly IssueLike[],
  base: readonly PropertyKey[],
  out: string[],
): void {
  for (const issue of issues) {
    const path = [...base, ...(issue.path ?? [])];
    if (issue.code === "unrecognized_keys") {
      for (const key of issue.keys ?? []) {
        out.push(`${pathText([...path, key])}: unexpected field`);
      }
      continue;
    }
    if (issue.code === "invalid_union" && Array.isArray(issue.errors)) {
      const before = out.length;
      for (const branch of issue.errors) collectIssues(branch, path, out);
      if (out.length === before) {
        out.push(`${pathText(path)}: ${issueMessage(issue)}`);
      }
      continue;
    }
    out.push(`${pathText(path)}: ${issueMessage(issue)}`);
  }
}
