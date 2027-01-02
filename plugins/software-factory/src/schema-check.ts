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
import YAML from "yaml";
import type { z } from "zod";
import { walkFiles } from "./core/files.js";
import { isJsonObject } from "./core/json.js";
import { readYaml } from "./core/records/io.js";
import {
  fileFindings,
  runConfigFindings,
  schemaFindings,
  taskDirFindings,
} from "./cli/commands/validate-files.js";
import type { ValidateKind } from "./cli/commands/types.js";
import { logger } from "./core/logger.js";
import { harnessEntrySchema } from "./kernel/config/harness-entry-schema.js";
import { allHarnessProfiles } from "./kernel/config/harness-profiles.js";
import {
  loadProcessConfig,
  processConfigSchema,
  processOverrideSchema,
  repoConfigSchema,
  rotationPolicySchema,
} from "./kernel/config.js";
import type { Finding } from "./kernel/findings.js";
import {
  gateArtifactRoot,
  gateTreeRoot,
  isExistingDir,
} from "./kernel/gate-roots.js";
import { kernelSchemaOutputs } from "./kernel/schemas.js";
import { outcomeSchema } from "./kernel/types/outcome.js";
import type { ProcessConfig } from "./kernel/types.js";

interface GateState {
  findings: string[];
  missing: string[];
  checked: number;
  legacyOutcomes: number;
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

/**
 * One outcome file: unversioned plain-object records come from before the
 * contract cutover and are counted without judging; versioned records (and
 * malformed or unparseable files) are checked strictly against `outcomeSchema`.
 */
function checkOutcomeFile(gate: GateState, file: string): void {
  const text = fs.readFileSync(file, "utf8");
  let parsed: unknown;
  try {
    parsed = YAML.parse(text);
  } catch (err) {
    gate.findings.push(`${file}: invalid YAML: ${(err as Error).message}`);
    return;
  }
  if (isJsonObject(parsed) && parsed.version === undefined) {
    gate.legacyOutcomes += 1;
    return;
  }
  reportFindings(gate, schemaFindings(text, file, outcomeSchema));
}

/** One file through the shared check list. */
async function checkKind(
  gate: GateState,
  file: string,
  kind: Parameters<typeof fileFindings>[0]["kind"],
): Promise<void> {
  if (kind === "outcome") {
    checkOutcomeFile(gate, file);
    return;
  }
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

/** Package-local schema-enforced files. */
function validatePackage(gate: GateState, packageRoot: string): void {
  const processFile = path.join(packageRoot, "config", "process.yaml");
  if (fs.existsSync(processFile)) {
    validateYamlFile(gate, processFile, processConfigSchema);
  } else {
    gate.missing.push(processFile);
  }
  validateHarnessProfiles(gate, [path.join(packageRoot, "config", "harness")]);
  validateGeneratedSchemas(gate, packageRoot);
}

/**
 * The generated kernel schemas under `config/schemas` must match what
 * `kernelSchemaOutputs` generates from the current schemas; a missing,
 * stale, or unexpected `.schema.json` file means the committed output
 * needs regenerating.
 */
function validateGeneratedSchemas(gate: GateState, packageRoot: string): void {
  const dir = path.join(packageRoot, "config", "schemas");
  const regenerate = "`bun bin/factory.ts schemas --out config/schemas`";
  if (!isExistingDir(dir)) {
    gate.findings.push(
      `${dir}: generated schemas directory missing; regenerate with ${regenerate}`,
    );
    return;
  }
  const expected = kernelSchemaOutputs();
  const expectedFiles = new Set(expected.map(({ file }) => file));
  for (const { file, json } of expected) {
    const target = path.join(dir, file);
    if (!fs.existsSync(target)) {
      gate.findings.push(
        `${target}: generated schema missing; regenerate with ${regenerate}`,
      );
      continue;
    }
    if (fs.readFileSync(target, "utf8") !== json) {
      gate.findings.push(
        `${target}: generated schema is stale; regenerate with ${regenerate}`,
      );
    }
  }
  for (const entry of fs.readdirSync(dir)) {
    if (entry.endsWith(".schema.json") && !expectedFiles.has(entry)) {
      gate.findings.push(
        `${path.join(dir, entry)}: unexpected generated schema; regenerate with ${regenerate}`,
      );
    }
  }
}

/** The harness profiles as a run config would use them, the repo's files over the package's; one checked item however many there are. */
function validateHarnessProfiles(gate: GateState, dirs: string[]): void {
  const unreadable: Finding[] = [];
  const lines = allHarnessProfiles(dirs, unreadable).flatMap(({ file, data }) =>
    schemaFindings(YAML.stringify(data), file, harnessEntrySchema),
  );
  reportFindings(gate, [
    ...unreadable.map(
      ({ file, key, message }) => `${file}: ${key}: ${message}`,
    ),
    ...lines,
  ]);
}

/**
 * Repository-level schema-enforced files. A direct run resolves the tree
 * under test from the package checkout; package-only callers export the
 * package alone, so gates.sh sets both FACTORY_TREE_ROOT (tree under test)
 * and FACTORY_REPO_ROOT (artifact checkout), and promote sets
 * FACTORY_TREE_ROOT to its clean export. A branch that changes a schema and
 * migrates the tree-owned files stays green; the base checkout's unmigrated
 * copies are not the tree's.
 */
function validateTree(gate: GateState, treeRoot: string): void {
  const shippedConfig = path.join(
    treeRoot,
    "plugins",
    "self-improve",
    "config",
  );
  for (const [name, schema] of [
    ["rotation-policy.yaml", rotationPolicySchema],
    ["process.yaml", processOverrideSchema],
  ] as const) {
    const file = path.join(shippedConfig, name);
    if (fs.existsSync(file)) {
      validateYamlFile(gate, file, schema);
    }
  }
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
  const overlays = path.join(factoryDir, "harness");
  if (fs.existsSync(overlays)) {
    validateHarnessProfiles(gate, [
      path.join(treeRoot, "plugins", "software-factory", "config", "harness"),
      overlays,
    ]);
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
  const taskFiles = walkFiles(factoryDir, (file) =>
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
    { pattern: /\/outcome\/[^/]+\.yaml$/, kind: "outcome" },
  ];
  const checkedFiles = new Set<string>();
  for (const { pattern, kind, skipDot } of artifactChecks) {
    for (const file of walkFiles(
      factoryDir,
      (f) =>
        pattern.test(f.split(path.sep).join("/")) &&
        !(skipDot && path.basename(f).startsWith(".")),
    )) {
      if (checkedFiles.has(file)) continue;
      checkedFiles.add(file);
      await checkKind(gate, file, kind);
    }
  }

  await validateDeclaredOutcomes(gate, artifactRoot, factoryDir, checkedFiles);
}

/** Files `started.yaml` declares as outcomes, outside the artifact globs. */
async function validateDeclaredOutcomes(
  gate: GateState,
  artifactRoot: string,
  factoryDir: string,
  checkedFiles: Set<string>,
): Promise<void> {
  const startedFiles = walkFiles(factoryDir, (file) =>
    /\/started\.yaml$/.test(file),
  );
  for (const startedFile of startedFiles) {
    const outcomeFile = await declaredOutcomeTarget(startedFile, artifactRoot);
    if (outcomeFile === undefined || checkedFiles.has(outcomeFile)) continue;
    checkedFiles.add(outcomeFile);
    if (!fs.existsSync(outcomeFile)) continue;
    await checkKind(gate, outcomeFile, "outcome");
  }
}

/** The outcome path one `started.yaml` declares, preferring an existing file. */
async function declaredOutcomeTarget(
  startedFile: string,
  artifactRoot: string,
): Promise<string | undefined> {
  let parsed: unknown;
  try {
    parsed = await readYaml(startedFile);
  } catch {
    return undefined;
  }
  const outcomePath = (parsed as { outcomePath?: unknown } | null)?.outcomePath;
  if (typeof outcomePath !== "string" || outcomePath === "") return undefined;
  // Declared paths are relative to the artifact root or to the record dir.
  const fromRoot = path.resolve(artifactRoot, outcomePath);
  const fromRecord = path.resolve(path.dirname(startedFile), outcomePath);
  if (fs.existsSync(fromRoot)) return fromRoot;
  if (fs.existsSync(fromRecord)) return fromRecord;
  return fromRoot;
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

/** Records a finding when a caller-named root is absent or not a directory. */
function requireRoot(
  gate: GateState,
  label: string,
  root: string | undefined,
): boolean {
  if (root === undefined || isExistingDir(root)) return true;
  gate.findings.push(
    `${root}: ${label} root does not exist or is not a directory`,
  );
  return false;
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
  /** 0 when every named root exists and every present file is valid; 1 otherwise. */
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
    legacyOutcomes: 0,
    taskConfig: { taskTypes: {}, flows: {} },
  };
  const artifactRoot =
    roots.artifactRoot ?? path.resolve(roots.packageRoot, "..", "..");
  const treeRoot = roots.treeRoot ?? artifactRoot;

  const packageOk = requireRoot(gate, "package", roots.packageRoot);
  const artifactOk = requireRoot(gate, "artifact", roots.artifactRoot);
  const treeOk =
    roots.treeRoot !== undefined
      ? requireRoot(gate, "tree", roots.treeRoot)
      : artifactOk;

  if (packageOk) validatePackage(gate, roots.packageRoot);
  if (treeOk) validateTree(gate, treeRoot);
  if (artifactOk) await validateArtifacts(gate, artifactRoot);
  if (
    treeOk ||
    (roots.runConfig !== undefined && path.isAbsolute(roots.runConfig))
  ) {
    validateRunConfig(gate, treeRoot, roots.runConfig);
  }

  const scope =
    treeRoot === artifactRoot
      ? artifactRoot
      : `tree ${treeRoot}, artifacts ${artifactRoot}`;
  const out = [
    `schema-check: ${gate.checked} schema-enforced file(s) valid under ${scope}`,
    ...(gate.legacyOutcomes > 0
      ? [
          `schema-check: ${gate.legacyOutcomes} legacy unversioned outcome file(s) skipped (not judged)`,
        ]
      : []),
    ...gate.missing.map((entry) => `schema-check: not present: ${entry}`),
  ];
  return { code: gate.findings.length > 0 ? 1 : 0, out, err: gate.findings };
}

/**
 * The roots a direct schema-validation run validates: the tree under test
 * from the package checkout and the real artifact checkout from that tree
 * (task worktrees lack .factory/artifacts). An explicit tree without an
 * artifact root keeps the old default above the package (the clean export's
 * checkout); an artifact root without a tree still leaves the tree resolved
 * from the package checkout. Empty env vars count as unset.
 */
export async function resolveSchemaRoots(
  packageRoot: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ artifactRoot: string; treeRoot: string }> {
  const treeEnv = env.FACTORY_TREE_ROOT || undefined;
  const repoEnv = env.FACTORY_REPO_ROOT || undefined;
  const treeRoot = treeEnv ?? gateTreeRoot(packageRoot, env);
  const artifactRoot =
    repoEnv ??
    (treeEnv
      ? path.resolve(packageRoot, "..", "..")
      : await gateArtifactRoot(treeRoot, env));
  return { artifactRoot, treeRoot };
}

/** The package script's entrypoint: cwd is the package. */
async function main(): Promise<number> {
  const packageRoot = process.cwd();
  const { artifactRoot, treeRoot } = await resolveSchemaRoots(packageRoot);
  const result = await schemaCheck({
    packageRoot,
    artifactRoot,
    treeRoot,
    ...(process.env.FACTORY_RUN_CONFIG
      ? { runConfig: process.env.FACTORY_RUN_CONFIG }
      : {}),
  });
  for (const line of result.err) logger.error(line);
  for (const line of result.out) logger.info(line);
  return result.code;
}

if (import.meta.main) process.exit(await main());
