/**
 * The schema-validation gate: walk the schema-enforced files and run the one
 * check list `factory validate` also reads (`cli/commands/validate-files.ts`),
 * so the gate and an agent's `validate` command agree on what is invalid.
 *
 * `schemaCheck` is the whole gate as a call, so a test reads the same findings
 * without spawning a second bun; the module's main is the thin entrypoint the
 * package script runs.
 */

import fs from "node:fs";
import path from "node:path";
import type { z } from "zod";
import {
  fileFindings,
  runConfigFindings,
  schemaFindings,
  taskDirFindings,
} from "./cli/commands/validate-files.js";
import type { ValidateKind } from "./cli/commands/types.js";
import { logger } from "./core/logger.js";
import {
  loadProcessConfig,
  processConfigSchema,
  processOverrideSchema,
  repoConfigSchema,
} from "./kernel/config.js";
import type { ProcessConfig } from "./kernel/types.js";

interface GateState {
  findings: string[];
  missing: string[];
  checked: number;
  /** Task types and flows; the tree's merged process layer, empty when unreadable. */
  taskConfig: Pick<ProcessConfig, "taskTypes" | "flows">;
}

/** Reports one file's findings and counts it valid only when it has none. */
function reportFindings(gate: GateState, lines: string[]): void {
  gate.findings.push(...lines);
  if (lines.length === 0) gate.checked += 1;
}

function validateYamlFile(
  gate: GateState,
  file: string,
  schema: z.ZodType<unknown>,
): void {
  reportFindings(
    gate,
    schemaFindings(fs.readFileSync(file, "utf8"), file, schema),
  );
}

/** One file through the shared check list. */
async function checkKind(
  gate: GateState,
  file: string,
  kind: Parameters<typeof fileFindings>[0]["kind"],
): Promise<void> {
  reportFindings(
    gate,
    await fileFindings({
      file,
      text: fs.readFileSync(file, "utf8"),
      kind,
      process: () => gate.taskConfig,
      flows: false,
    }),
  );
}

function walk(dir: string, predicate: (file: string) => boolean): string[] {
  const found: string[] = [];
  if (!fs.existsSync(dir)) return found;
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) found.push(...walk(full, predicate));
    else if (entry.isFile() && predicate(full)) found.push(full);
  }
  return found;
}

/** Package-local schema-enforced files. */
function validatePackage(gate: GateState, packageRoot: string): void {
  const processFile = path.join(packageRoot, "config", "process.yaml");
  if (fs.existsSync(processFile)) {
    validateYamlFile(gate, processFile, processConfigSchema);
  } else {
    gate.missing.push(processFile);
  }
}

/**
 * Repository-level schema-enforced files. gates.sh exports the package alone,
 * so both roots arrive in the environment: FACTORY_REPO_ROOT carries the
 * artifact checkout (tasks, class, outcomes) while FACTORY_TREE_ROOT carries
 * the git toplevel of the tree under test (repo/run config, process override).
 * A branch that changes a schema and migrates the tree-owned files stays
 * green; the base checkout's unmigrated copies are not the tree's.
 */
function validateTree(gate: GateState, treeRoot: string): void {
  const factoryDir = path.join(treeRoot, ".factory");
  if (!fs.existsSync(factoryDir)) {
    gate.missing.push(`${factoryDir} (tree-level: repo/run config)`);
    return;
  }
  const repo = path.join(factoryDir, "repo.yaml");
  if (fs.existsSync(repo)) {
    validateYamlFile(gate, repo, repoConfigSchema);
  } else {
    gate.missing.push(repo);
  }
  const run = path.join(factoryDir, "run.yaml");
  if (fs.existsSync(run)) {
    reportFindings(gate, runConfigFindings(run));
  } else {
    gate.missing.push(run);
  }
  const override = path.join(factoryDir, "process.yaml");
  if (fs.existsSync(override)) {
    validateYamlFile(gate, override, processOverrideSchema);
  }
}

/** Artifact-checkout files: tasks, holds, class, infra and outcomes. */
async function validateArtifacts(
  gate: GateState,
  artifactRoot: string,
): Promise<void> {
  const factoryDir = path.join(artifactRoot, ".factory");
  if (!fs.existsSync(factoryDir)) {
    gate.missing.push(
      `${factoryDir} (artifact-level: tasks, class, infra, outcomes)`,
    );
    return;
  }
  // The artifact checkout's merged process layer supplies the task types its
  // files name. Its repo/run files belong to another checkout, so only the
  // process layer is read; a broken process file is reported here too.
  try {
    const processConfig = loadProcessConfig(artifactRoot);
    gate.taskConfig = {
      taskTypes: processConfig.taskTypes ?? {},
      flows: processConfig.flows,
    };
  } catch (err) {
    gate.findings.push(
      `${factoryDir}: task types unavailable: ${(err as Error).message}`,
    );
  }

  // Task files, grouped by their containing directory.
  const taskFiles = walk(factoryDir, (file) =>
    /\/tasks\/[^/]+\.md$/.test(file),
  );
  const taskDirs = [
    ...new Set(taskFiles.map((file) => path.dirname(file))),
  ].sort();
  for (const dir of taskDirs) {
    const result = await taskDirFindings(dir, gate.taskConfig.taskTypes);
    for (const finding of result.findings) gate.findings.push(finding);
    gate.checked += result.checked;
  }

  // Holds are one YAML per steer or open concern; dotfiles are the writer's
  // temp siblings, not holds `readHolds` would read.
  const artifactChecks: {
    pattern: RegExp;
    kind: ValidateKind;
    skipDot?: true;
  }[] = [
    { pattern: /\/mailbox\/holds\/[^/]+\.ya?ml$/, kind: "hold", skipDot: true },
    { pattern: /\/class\.yaml$/, kind: "class" },
    { pattern: /\/infra\.yaml$/, kind: "infra" },
    { pattern: /\/outcome\.yaml$/, kind: "outcome" },
  ];
  for (const { pattern, kind, skipDot } of artifactChecks) {
    for (const file of walk(
      factoryDir,
      (f) => pattern.test(f) && !(skipDot && path.basename(f).startsWith(".")),
    )) {
      await checkKind(gate, file, kind);
    }
  }
}

/** The kernel's explicit run-config path, when the operator set one. */
function validateRunConfig(
  gate: GateState,
  treeRoot: string,
  runConfig: string | undefined,
): void {
  if (!runConfig) return;
  const file = path.resolve(treeRoot, runConfig);
  if (fs.existsSync(file)) {
    reportFindings(gate, runConfigFindings(file));
  } else {
    gate.missing.push(`${file} (FACTORY_RUN_CONFIG)`);
  }
}

export async function schemaCheck(roots: {
  /** The package checkout whose `config/process.yaml` is validated. */
  packageRoot: string;
  /** The artifact checkout; defaults to the repository above `packageRoot`. */
  artifactRoot?: string;
  /** The tree under test; defaults to `artifactRoot`. */
  treeRoot?: string;
  /** An explicit run-config path, resolved under the tree. */
  runConfig?: string;
}): Promise<{
  /** 0 when every present file is valid; 1 when any finding was reported. */
  code: number;
  /** The summary and absent-file lines the gate writes to stdout. */
  out: string[];
  /** The findings the gate writes to stderr. */
  err: string[];
}> {
  const gate: GateState = {
    findings: [],
    missing: [],
    checked: 0,
    taskConfig: { taskTypes: {}, flows: {} },
  };
  const artifactRoot =
    roots.artifactRoot ?? path.resolve(roots.packageRoot, "..", "..");
  const treeRoot = roots.treeRoot ?? artifactRoot;

  validatePackage(gate, roots.packageRoot);
  validateTree(gate, treeRoot);
  await validateArtifacts(gate, artifactRoot);
  validateRunConfig(gate, treeRoot, roots.runConfig);

  const scope =
    treeRoot === artifactRoot
      ? artifactRoot
      : `tree ${treeRoot}, artifacts ${artifactRoot}`;
  const out = [
    `schema-check: ${gate.checked} schema-enforced file(s) valid under ${scope}`,
    ...gate.missing.map((entry) => `schema-check: not present: ${entry}`),
  ];
  return { code: gate.findings.length > 0 ? 1 : 0, out, err: gate.findings };
}

/** The package script's entrypoint: cwd is the package, roots come from env. */
async function main(): Promise<number> {
  const result = await schemaCheck({
    packageRoot: process.cwd(),
    ...(process.env.FACTORY_REPO_ROOT
      ? { artifactRoot: process.env.FACTORY_REPO_ROOT }
      : {}),
    ...(process.env.FACTORY_TREE_ROOT
      ? { treeRoot: process.env.FACTORY_TREE_ROOT }
      : {}),
    ...(process.env.FACTORY_RUN_CONFIG
      ? { runConfig: process.env.FACTORY_RUN_CONFIG }
      : {}),
  });
  for (const line of result.err) logger.error(line);
  for (const line of result.out) logger.info(line);
  return result.code;
}

if (import.meta.main) process.exit(await main());
