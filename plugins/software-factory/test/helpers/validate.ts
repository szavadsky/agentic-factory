import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { dispatch } from "../../src/cli/dispatch.js";
import { BOUNDARY_STEPS } from "../../src/kernel/types.js";

export function taskFile(slug: string, deps: string[]): string {
  return `---\nslug: ${slug}\ntitle: ${slug}\nkind: task\nflow: implement-review\ndeps: [${deps.join(", ")}]\nscope:\n  - "src/**"\n---\n\nDone when: ${slug} works\n`;
}

export function writeFile(root: string, rel: string, content: string): string {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, "utf8");
  return abs;
}

/**
 * The minimal run config that satisfies `process.yaml`'s defaults: every
 * boundary alias, reviewer and flow alias, no subscription pool needed. The
 * omp harness names an executable that exists on every host, so pre-flight
 * does not depend on an installed omp (CI runners have none).
 */
export function validRunConfig(): string {
  const names = new Set<string>([
    ...BOUNDARY_STEPS,
    "plan-reviewer",
    "pack-preparer",
    "plan-checker",
    "implementer",
    "implementer-b",
    "researcher",
    "reviewer",
    "qa",
    "steward",
  ]);
  const lines = [...names].map(
    (name) => `  ${name}: { harness: omp, model: ${name}-model }`,
  );
  return `harnesses:\n  omp: { binary: /bin/sh, compaction: { enabled: true } }\naliases:\n${lines.join("\n")}\n`;
}

const PACKAGE_ROOT = path.resolve(
  fileURLToPath(new URL("../..", import.meta.url)),
);

/**
 * `factory validate` in a child process, for cases whose answer depends on
 * PATH: Bun.which reads PATH at process start, so a stub directory only
 * reaches pre-flight through a fresh process environment.
 */
export function runValidateChild(
  file: string | undefined,
  extraArgs: string[] = [],
  env: Record<string, string> = {},
): { code: number; out: string; err: string } {
  const args = [
    process.execPath,
    path.join(PACKAGE_ROOT, "bin/factory.ts"),
    "validate",
    ...extraArgs,
  ];
  if (file !== undefined) args.push(file);
  const child = Bun.spawnSync(args, {
    cwd: process.env.FACTORY_TREE_ROOT ?? PACKAGE_ROOT,
    env: { ...process.env, ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    code: child.exitCode ?? 1,
    out: child.stdout.toString(),
    err: child.stderr.toString(),
  };
}

export async function runValidate(
  file: string | undefined,
  extraArgs: string[] = [],
): Promise<{
  code: number;
  out: string;
  err: string;
}> {
  const logs: string[] = [];
  const errors: string[] = [];
  const origLog = console.log;
  const origErr = console.error;
  console.log = (...args: unknown[]) => {
    logs.push(args.map(String).join(" "));
  };
  console.error = (...args: unknown[]) => {
    errors.push(args.map(String).join(" "));
  };
  try {
    const args = ["validate", ...extraArgs];
    if (file !== undefined) {
      args.push(file);
    }
    const code = await dispatch(args);
    return { code, out: logs.join("\n"), err: errors.join("\n") };
  } finally {
    console.log = origLog;
    console.error = origErr;
  }
}

export function withTmp(
  fn: (root: string) => Promise<void>,
): () => Promise<void> {
  return async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "factory-validate-"));
    try {
      await fn(root);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  };
}
