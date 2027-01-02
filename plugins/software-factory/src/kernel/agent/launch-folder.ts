/**
 * One agent's launch folder: identity-derived path inside its working
 * directory (excluded from git via `.git/info/exclude`), idempotent atomic
 * prepare and per-step files. Reclaimed only when its owner retires (never at
 * turn end).
 */

import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { stringify as stringifyYaml } from "yaml";
import { git } from "../../core/git/exec.js";
import { ACCEPTANCE_FILE, encodeFacts } from "../acceptance/facts-io.js";
import { fieldDescriptionsFromLibrary } from "../field-descriptions.js";
import {
  invocationSchemaFile,
  invocationSchemas,
} from "../invocation-schema.js";
import type {
  DeliverableTarget,
  InvocationSchemaContract,
  InvocationSchemaEntry,
} from "../invocation-schema-types.js";
import type { PromptLibrary } from "../prompts.js";
import { shellQuote } from "../../core/shell-quote.js";
import { MAIN_ARCHITECT } from "../tasks.js";
import type { GoalPaths, KernelRuntime, RecordStart } from "../types.js";
import { renderPreparedAsk } from "./launch-folder-ask.js";
import { defaultInvocationContract } from "./launch-folder-contract.js";
import { launchFolderRecords } from "./launch-folder-records.js";
import { prepareFolderSync } from "./launch-folder-store.js";
import { writeTextSync } from "../../core/atomic-write.js";
import { LAUNCH_FOLDERS_DIR } from "./launch-folder-types.js";
import type {
  LaunchFolderIdentity,
  LaunchFolderMeta,
  LaunchFolderSessionOptions,
  PreparedFolderAsk,
  RecordsRedactor,
  ReferencedChange,
} from "./launch-folder-types.js";
import {
  validationArgv,
  validationScriptSource,
} from "./launch-folder-validation.js";

const SHARED_ARCHITECT_STEPS = new Set([
  "architect",
  "planreturn",
  "subarchitect",
]);

/** Goal name used as the folder's first path segment. */
export function goalNameOf(goalDir: string): string {
  return path.basename(path.resolve(goalDir));
}

export function goalSegmentOf(goal: string): string {
  return goal.replace(/[^A-Za-z0-9._-]+/g, "-") || "goal";
}

/** Root under `cwd` holding launch folders (inside the agent's working directory). */
export function launchFoldersRoot(cwd: string): string {
  return path.join(cwd, LAUNCH_FOLDERS_DIR);
}

/** Legacy root beside worktrees (`.folders` under `worktreeRoot`), still swept on reclaim. */
export function legacyLaunchFoldersRoot(
  paths: Pick<GoalPaths, "worktreeRoot">,
): string {
  return path.join(paths.worktreeRoot, LAUNCH_FOLDERS_DIR);
}

function sharedArchitectOwner(
  runtime: Pick<KernelRuntime, "configs">,
  step: string,
): string | undefined {
  if (SHARED_ARCHITECT_STEPS.has(step)) return MAIN_ARCHITECT;
  const flows = runtime.configs.process.architecture?.flows ?? [];
  for (const flow of flows) {
    for (const candidate of flow.steps) {
      if (candidate.id === step && candidate.session === "architect") {
        return MAIN_ARCHITECT;
      }
    }
  }
  return undefined;
}

/**
 * The identity a turn's folder is keyed by: goal + the session owner resumed
 * (the main architect or an epic's subarchitect for shared-session steps),
 * otherwise task + step, or step + scope for goal-level turns with no task.
 */
export function launchIdentityFor(
  runtime: Pick<KernelRuntime, "paths" | "configs">,
  meta: Pick<RecordStart, "step" | "slug" | "architect">,
): LaunchFolderIdentity {
  const goal = goalNameOf(runtime.paths.goalDir);
  if (meta.slug !== undefined && meta.slug !== "") {
    return { kind: "task", goal, slug: meta.slug, step: meta.step };
  }
  const shared = sharedArchitectOwner(runtime, meta.step);
  if (shared !== undefined) {
    return { kind: "architect", goal, owner: meta.architect ?? shared };
  }
  return {
    kind: "step",
    goal,
    step: meta.step,
    scope: meta.architect ?? MAIN_ARCHITECT,
  };
}

/** Stable short digest naming one identity inside its goal's folder root. */
export function launchIdentityKey(identity: LaunchFolderIdentity): string {
  const parts =
    identity.kind === "architect"
      ? ["architect", identity.goal, identity.owner]
      : identity.kind === "task"
        ? ["task", identity.goal, identity.slug, identity.step]
        : ["step", identity.goal, identity.step, identity.scope];
  return createHash("sha256")
    .update(JSON.stringify(parts))
    .digest("hex")
    .slice(0, 12);
}

/** Pure short path of one identity's launch folder inside its working directory. */
export function launchFolderPath(
  cwd: string,
  identity: LaunchFolderIdentity,
): string {
  return path.join(
    launchFoldersRoot(cwd),
    goalSegmentOf(identity.goal),
    launchIdentityKey(identity),
  );
}

/** One step's directory inside its identity's launch folder. */
export function launchStepDir(
  cwd: string,
  identity: LaunchFolderIdentity,
  step: string,
): string {
  return path.join(launchFolderPath(cwd, identity), "steps", step);
}

/** Git HEAD of `cwd`, or undefined when `cwd` is not a readable git worktree. */
export async function currentHeadCommit(
  cwd: string,
): Promise<string | undefined> {
  if (!fs.existsSync(path.join(cwd, ".git"))) return undefined;
  try {
    const result = await git(cwd, ["rev-parse", "HEAD"], { allowFail: true });
    if (result.code !== 0) return undefined;
    const head = result.stdout.trim();
    return head === "" ? undefined : head;
  } catch {
    return undefined;
  }
}

/** One turn's prepared launch folder handle and content writer. */
export class LaunchFolderSession {
  readonly folderPath: string;
  readonly manifestPath: string;
  readonly stepDir: string;
  readonly schemasDir: string;
  readonly outcomeSchemaPath: string;
  readonly schemas: readonly InvocationSchemaEntry[];
  readonly validationScriptPath: string;
  readonly validationCommand: string;
  private readonly deliverableTargets: readonly DeliverableTarget[];
  private readonly validationScript: string;
  /** Step files written once per prepare: a live steer may rewrite the facts. */
  private readonly stepFiles: Record<string, string>;
  readonly contract: InvocationSchemaContract;
  private readonly runtime: KernelRuntime;
  private readonly identity: LaunchFolderIdentity;
  private readonly step: string;
  private readonly promptName: string;
  readonly outcomePath: string;
  private readonly redact?: RecordsRedactor;
  private readonly cwd: string;
  private readonly meta: LaunchFolderMeta;
  private readonly head?: string;
  private readonly library: PromptLibrary;
  private prepared = false;
  private contextFiles = new Map<string, string>();
  private lastManifest = "";

  constructor(options: LaunchFolderSessionOptions) {
    this.runtime = options.runtime;
    this.identity = options.identity;
    this.step = options.step;
    this.promptName = options.promptName;
    this.cwd = options.cwd;
    this.meta = options.meta;
    this.head = options.head;
    this.library = options.library;
    this.folderPath = launchFolderPath(options.cwd, options.identity);
    this.manifestPath = path.join(this.folderPath, "manifest.yaml");
    this.stepDir = launchStepDir(options.cwd, options.identity, options.step);
    const records = launchFolderRecords(options, this.stepDir);
    this.outcomePath = records.outcomePath;
    this.redact = records.redact;
    this.schemasDir = path.join(this.stepDir, "schemas");
    this.outcomeSchemaPath = path.join(
      this.stepDir,
      invocationSchemaFile("outcome"),
    );
    this.contract =
      options.invocationContract ?? defaultInvocationContract(options);
    this.schemas = invocationSchemas(
      this.contract,
      fieldDescriptionsFromLibrary(options.library),
    );
    this.stepFiles = Object.fromEntries(
      this.schemas.map((entry) => [entry.file, entry.yaml]),
    );
    if (options.facts) {
      const { step, outcomeSchema, deliverables, ...offer } = this.contract;
      this.stepFiles[ACCEPTANCE_FILE] = encodeFacts(
        {
          ...options.facts,
          offer,
        },
        this.redact,
      );
    }
    this.deliverableTargets = options.deliverableTargets ?? [];
    this.validationScriptPath = path.join(this.stepDir, "validate.ts");
    this.validationCommand = `${shellQuote(process.execPath)} ${shellQuote(this.validationScriptPath)}`;
    this.validationScript = validationScriptSource(
      validationArgv(options.runtime),
      {
        step: this.step,
        ...(options.facts
          ? { acceptancePath: path.join(this.stepDir, ACCEPTANCE_FILE) }
          : {}),
        outcomePath: this.outcomePath,
        deliverables: this.deliverableTargets,
      },
    );
  }

  private stringValue(
    values: Readonly<Record<string, unknown>>,
    key: string,
  ): string | undefined {
    const value = values[key];
    return typeof value === "string" && value !== "" ? value : undefined;
  }

  private goalSection(
    values: Readonly<Record<string, unknown>>,
  ): Record<string, unknown> {
    const goal: Record<string, unknown> = {
      name: this.identity.goal,
      dir: path.resolve(this.runtime.paths.goalDir),
      checkout: this.runtime.paths.goalCheckout,
    };
    const intent = this.stringValue(values, "intent_path");
    if (intent !== undefined) goal.intent = intent;
    return goal;
  }

  private taskSection(
    values: Readonly<Record<string, unknown>>,
  ): Record<string, unknown> | undefined {
    const task: Record<string, unknown> = {};
    if (this.meta.slug !== undefined) task.slug = this.meta.slug;
    const taskPath = this.stringValue(values, "task_path");
    if (taskPath !== undefined) task.path = taskPath;
    if (this.meta.revision !== undefined) task.revision = this.meta.revision;
    if (this.meta.round !== undefined) task.round = this.meta.round;
    return Object.keys(task).length > 0 ? task : undefined;
  }

  private planSection(
    values: Readonly<Record<string, unknown>>,
  ): Record<string, unknown> | undefined {
    const plan: Record<string, unknown> = {};
    const planPath = this.stringValue(values, "plan_path");
    const parentPlan = this.stringValue(values, "parent_plan_path");
    const plans = this.stringValue(values, "plans");
    if (planPath !== undefined) plan.path = planPath;
    if (parentPlan !== undefined) plan.parent = parentPlan;
    if (plans !== undefined) plan.owned = plans;
    return Object.keys(plan).length > 0 ? plan : undefined;
  }

  private packSection(
    values: Readonly<Record<string, unknown>>,
  ): Record<string, unknown> | undefined {
    const pack: Record<string, unknown> = {};
    const packPath = this.stringValue(values, "pack_path");
    const frontPack = this.stringValue(values, "front_pack");
    if (packPath !== undefined) pack.path = packPath;
    if (frontPack !== undefined) pack.front = frontPack;
    return Object.keys(pack).length > 0 ? pack : undefined;
  }

  private worktreesSection(
    values: Readonly<Record<string, unknown>>,
  ): Record<string, unknown> {
    const worktrees: Record<string, unknown> = {
      cwd: this.cwd,
      checkout:
        this.stringValue(values, "checkout") ?? this.runtime.paths.goalCheckout,
    };
    const worktree = this.stringValue(values, "worktree");
    const worktreesText = this.stringValue(values, "worktrees");
    if (worktree !== undefined) worktrees.worktree = worktree;
    if (worktreesText !== undefined) worktrees.worktrees = worktreesText;
    if (this.runtime.repoPaths.length > 1) {
      worktrees.repos = this.runtime.repoPaths.map((repo) => ({
        repo: path.basename(repo.repoRoot),
        worktree_root: repo.worktreeRoot,
        checkout: repo.goalCheckout,
      }));
    }
    return worktrees;
  }

  private commitsSection(
    values: Readonly<Record<string, unknown>>,
  ): Record<string, unknown> | undefined {
    const commits: Record<string, unknown> = {};
    const base = this.stringValue(values, "base_hash") ?? this.meta.base;
    const head =
      this.stringValue(values, "head_hash") ??
      this.stringValue(values, "integration_head") ??
      this.stringValue(values, "goal_head") ??
      this.head;
    if (base !== undefined) commits.base = base;
    if (head !== undefined) commits.head = head;
    return Object.keys(commits).length > 0 ? commits : undefined;
  }

  private schemasSection(): Record<string, unknown> | undefined {
    if (this.schemas.length === 0) return undefined;
    const section: Record<string, unknown> = {};
    for (const entry of this.schemas) {
      section[entry.kind] = {
        path: ["steps", this.step, entry.file].join("/"),
        bytes: Buffer.byteLength(entry.yaml, "utf8"),
      };
    }
    return section;
  }

  private filesSection(): Record<string, unknown> {
    const files: Record<string, unknown> = {};
    for (const relative of [...this.contextFiles.keys()].sort()) {
      const content = this.contextFiles.get(relative) ?? "";
      const key = relative.split(path.sep).join("/");
      files[key] = {
        path: ["steps", this.step, key].join("/"),
        bytes: Buffer.byteLength(content, "utf8"),
      };
    }
    return files;
  }

  private manifestFor(
    values: Readonly<Record<string, unknown>>,
  ): Record<string, unknown> {
    const task = this.taskSection(values);
    const plan = this.planSection(values);
    const pack = this.packSection(values);
    const commits = this.commitsSection(values);
    const schemas = this.schemasSection();
    const manifest: Record<string, unknown> = {
      version: 1,
      identity: this.identity,
      step: this.step,
      prompt: this.promptName,
      iteration: this.meta.iteration,
      outcome_path: this.outcomePath,
      goal: this.goalSection(values),
      ...(task !== undefined ? { task } : {}),
      ...(plan !== undefined ? { plan } : {}),
      ...(pack !== undefined ? { pack } : {}),
      worktrees: this.worktreesSection(values),
      ...(commits !== undefined ? { commits } : {}),
      validation: {
        command: this.validationCommand,
        script: ["steps", this.step, "validate.ts"].join("/"),
        outcome: this.outcomePath,
        ...(this.deliverableTargets.length > 0
          ? { deliverables: this.deliverableTargets }
          : {}),
      },
      ...(schemas !== undefined ? { schemas } : {}),
      files: this.filesSection(),
    };
    if (this.meta.architect !== undefined)
      manifest.architect = this.meta.architect;
    return manifest;
  }

  private manifestText(values: Readonly<Record<string, unknown>>): string {
    const text = stringifyYaml(this.manifestFor(values), { lineWidth: 0 });
    return this.redact ? this.redact(text) : text;
  }

  private writeManifest(
    values: Readonly<Record<string, unknown>>,
    force: boolean,
  ): void {
    const text = this.manifestText(values);
    if (
      !force &&
      text === this.lastManifest &&
      fs.existsSync(this.manifestPath)
    ) {
      return;
    }
    writeTextSync(this.manifestPath, text);
    this.lastManifest = text;
  }

  private syncFiles(
    values: Readonly<Record<string, unknown>>,
    files: Readonly<Record<string, string>>,
  ): void {
    let changed = false;
    for (const [relative, content] of Object.entries(this.stepFiles)) {
      const file = path.join(this.stepDir, relative);
      if (fs.existsSync(file)) continue;
      writeTextSync(file, content);
      changed = true;
    }
    for (const relative of Object.keys(files).sort()) {
      const content = files[relative]!;
      const file = path.join(this.stepDir, relative);
      if (this.contextFiles.get(relative) === content && fs.existsSync(file)) {
        continue;
      }
      writeTextSync(file, content);
      this.contextFiles.set(relative, content);
      changed = true;
    }
    if (changed || !fs.existsSync(this.manifestPath))
      this.writeManifest(values, false);
  }

  /** Renders one ask and writes the prepared files it points at. */
  render(
    prompt: string,
    values: Readonly<Record<string, unknown>>,
    variables?: readonly string[],
    changes?: readonly ReferencedChange[],
  ): string {
    const rendered: PreparedFolderAsk = renderPreparedAsk(prompt, values, {
      folderPath: this.folderPath,
      manifestPath: this.manifestPath,
      step: this.step,
      outcomePath: this.outcomePath,
      validationCommand: this.validationCommand,
      hasExtraDeliverables: this.deliverableTargets.length > 0,
      library: this.library,
      ...(this.redact ? { redact: this.redact } : {}),
      ...(variables !== undefined ? { variables } : {}),
      ...(changes !== undefined ? { changes } : {}),
    });
    if (!this.prepared || !fs.existsSync(this.stepDir)) {
      this.contextFiles = new Map(Object.entries(rendered.files));
      const manifest = this.manifestText(values);
      const content: Record<string, string> = {
        ...this.stepFiles,
        ...rendered.files,
        "validate.ts": this.validationScript,
      };
      prepareFolderSync(this.folderPath, this.step, content, manifest);
      this.lastManifest = manifest;
      this.prepared = true;
    } else {
      this.syncFiles(values, rendered.files);
    }
    // A folder-local outcome sits below the step directory; agents expect its parent to exist, as a record's does.
    if (this.outcomePath.startsWith(this.stepDir + path.sep))
      fs.mkdirSync(path.dirname(this.outcomePath), { recursive: true });
    const queueDir = this.stringValue(values, "queue_dir");
    if (
      queueDir !== undefined &&
      (queueDir === this.stepDir ||
        queueDir.startsWith(this.stepDir + path.sep))
    )
      fs.mkdirSync(queueDir, { recursive: true });
    return rendered.instruction;
  }
}
