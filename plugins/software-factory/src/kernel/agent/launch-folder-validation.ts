/** Validation command wiring for one launch folder step. */

import fs from "node:fs";
import { cliEntryPath } from "../../core/package-root.js";
import type { DeliverableTarget } from "../invocation-schema-types.js";
import type { KernelRuntime } from "../types.js";
import type {
  ValidationArgv,
  ValidationScriptOptions,
} from "./launch-folder-types.js";

/** The pinned CLI invocation the folder's validation script forwards to. */
export function validationArgv(runtime: KernelRuntime): ValidationArgv {
  const configured = runtime.configs.files?.run;
  const runConfig =
    configured !== undefined && fs.existsSync(configured)
      ? configured
      : undefined;
  return {
    execPath: process.execPath,
    args: [
      cliEntryPath(),
      "validate",
      ...(runConfig !== undefined ? ["--run-config", runConfig] : []),
    ],
  };
}

function nonEmptyString(
  vars: Readonly<Record<string, unknown>>,
  key: string,
): string | undefined {
  const value = vars[key];
  return typeof value === "string" && value !== "" ? value : undefined;
}

/** Resolves the non-outcome deliverable paths a step's `validate.ts` checks. */
export function deliverableTargetsFor(
  step: string,
  promptName: string,
  vars: Readonly<Record<string, unknown>>,
): DeliverableTarget[] {
  const targets: DeliverableTarget[] = [];
  const classPath = nonEmptyString(vars, "class_path");
  const tasksDir = nonEmptyString(vars, "tasks_dir");
  const holdsDir = nonEmptyString(vars, "holds_dir");
  const infraPath = nonEmptyString(vars, "infra_path");
  const queueDir = nonEmptyString(vars, "queue_dir");
  if (step === "front") {
    if (classPath) {
      targets.push({ kind: "file", path: classPath, required: true });
    }
    if (tasksDir) {
      targets.push({
        kind: "dir",
        path: tasksDir,
        extensions: [".md"],
        validateDirectoryViaFirstFile: true,
      });
    }
  } else if (step === "pm") {
    if (tasksDir) {
      targets.push({
        kind: "dir",
        path: tasksDir,
        extensions: [".md"],
        validateDirectoryViaFirstFile: true,
      });
    }
    if (holdsDir) {
      targets.push({
        kind: "dir",
        path: holdsDir,
        extensions: [".yaml", ".yml"],
      });
    }
  } else if (step === "front-type" || promptName === "front-type") {
    if (tasksDir) {
      targets.push({
        kind: "dir",
        path: tasksDir,
        extensions: [".md"],
        validateDirectoryViaFirstFile: true,
      });
    }
  } else if (step === "infra" || promptName === "infra") {
    if (infraPath) {
      targets.push({ kind: "file", path: infraPath, required: true });
    }
  }
  if (queueDir !== undefined)
    targets.push({
      kind: "dir",
      path: queueDir,
      extensions: [".md"],
      validateDirectoryViaFirstFile: true,
    });
  return targets;
}

/** Deterministic cross-platform bun entry forwarding args or checking all step deliverables. */
export function validationScriptSource(
  argv: ValidationArgv,
  options: ValidationScriptOptions = {},
): string {
  const deliverables = options.deliverables ?? [];
  const stepArgs =
    options.acceptancePath !== undefined
      ? ["--acceptance", options.acceptancePath]
      : options.step
        ? ["--step", options.step]
        : [];
  const baseLines = [
    "// Generated with the launch folder; edits affect only this turn's self-check.",
    `// Pinned invocation: ${[argv.execPath, ...argv.args].join(" ")}`,
    'import { spawnSync } from "node:child_process";',
  ];
  if (deliverables.length === 0) {
    return [
      ...baseLines,
      "",
      "const result = spawnSync(",
      `  ${JSON.stringify(argv.execPath)},`,
      `  [...${JSON.stringify([...argv.args, ...stepArgs])}, ...process.argv.slice(2)],`,
      '  { stdio: "inherit" },',
      ");",
      "if (result.error) {",
      "  process.stderr.write(`${result.error.message}\\n`);",
      "  process.exit(1);",
      "}",
      "process.exit(result.status ?? 1);",
      "",
    ].join("\n");
  }
  const outcomePath = options.outcomePath ?? "";
  return [
    ...baseLines,
    'import fs from "node:fs";',
    'import path from "node:path";',
    "",
    `const EXEC = ${JSON.stringify(argv.execPath)};`,
    `const BASE_ARGS = ${JSON.stringify(argv.args)};`,
    `const STEP_ARGS = ${JSON.stringify(stepArgs)};`,
    `const OUTCOME_PATH = ${JSON.stringify(outcomePath)};`,
    `const DELIVERABLES = ${JSON.stringify(deliverables)};`,
    "",
    "function runValidate(extraArgs) {",
    '  const result = spawnSync(EXEC, [...BASE_ARGS, ...extraArgs], { stdio: "inherit" });',
    "  if (result.error) {",
    "    process.stderr.write(`${result.error.message}\\n`);",
    "    return 1;",
    "  }",
    "  return result.status ?? 1;",
    "}",
    "",
    "const forwarded = process.argv.slice(2);",
    "if (forwarded.length > 0) {",
    "  process.exit(runValidate([...STEP_ARGS, ...forwarded]));",
    "}",
    "",
    "let failed = false;",
    "const files = OUTCOME_PATH ? [OUTCOME_PATH] : [];",
    "for (const target of DELIVERABLES) {",
    '  if (target.kind === "file") {',
    "    if (fs.existsSync(target.path)) {",
    "      files.push(target.path);",
    "    } else if (target.required) {",
    "      process.stderr.write(`missing required deliverable: ${target.path}\\n`);",
    "      failed = true;",
    "    }",
    '  } else if (target.kind === "dir") {',
    "    if (!fs.existsSync(target.path)) continue;",
    "    const matches = fs",
    "      .readdirSync(target.path, { withFileTypes: true })",
    "      .filter((entry) => entry.isFile())",
    "      .map((entry) => entry.name)",
    "      .filter((name) => target.extensions.some((ext) => name.toLowerCase().endsWith(ext)))",
    "      .sort()",
    "      .map((name) => path.join(target.path, name));",
    "    files.push(...(target.validateDirectoryViaFirstFile ? matches.slice(0, 1) : matches));",
    "  }",
    "}",
    "if (files.length > 0 && runValidate([...STEP_ARGS, ...files]) !== 0) failed = true;",
    "process.exit(failed ? 1 : 0);",
    "",
  ].join("\n");
}
