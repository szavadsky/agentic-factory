/** Validation command wiring for one launch folder step. */

import fs from "node:fs";
import { cliEntryPath } from "../../core/package-root.js";
import type { KernelRuntime } from "../types.js";
import type { ValidationArgv } from "./launch-folder-types.js";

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

/** Deterministic cross-platform bun entry forwarding its args to the CLI. */
export function validationScriptSource(argv: ValidationArgv): string {
  return [
    "// Generated with the launch folder; edits affect only this turn's self-check.",
    `// Pinned invocation: ${[argv.execPath, ...argv.args].join(" ")}`,
    'import { spawnSync } from "node:child_process";',
    "",
    "const result = spawnSync(",
    `  ${JSON.stringify(argv.execPath)},`,
    `  [...${JSON.stringify(argv.args)}, ...process.argv.slice(2)],`,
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
