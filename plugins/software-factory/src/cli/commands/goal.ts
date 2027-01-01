/** Goal init, status and steer commands. */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import yaml from "yaml";
import { git } from "../../core/git/exec.js";
import { writeTextAtomic } from "../../core/atomic-write.js";
import { readText } from "../../core/records/io.js";
import {
  configFilePaths,
  loadConfigs,
  repoConfigSchema,
  resolveGoalPaths,
  resolveGoalRepos,
  resolveLaunchTarget,
} from "../../kernel/config.js";
import { summaryRelPath } from "../../kernel/context-pack.js";
import { derive } from "../../kernel/derive.js";
import { devCicdGateCatalog } from "../../kernel/dev-cicd-gates.js";
import {
  PREFLIGHT_PASS_STEP,
  PREFLIGHT_REFUSAL_STEP,
  PREFLIGHT_WARNING_STEP,
} from "../../kernel/preflight-records.js";
import {
  isSelfBuildRepo,
  redPromotionWarning,
} from "../../kernel/preflight.js";
import { aliasEffortLevels } from "../../kernel/pricing.js";
import { type GoalLockProbe, readGoalLock } from "../../kernel/lock.js";
import {
  collectStatus,
  inFlightSlugs,
  readStatus,
  renderStatus,
  renderStatusYaml,
} from "../../kernel/status.js";
import { duplicateSeqs, recordPath } from "../../kernel/store.js";
import { createArtifactStore } from "../../kernel/store-backend.js";
import type { ArtifactStore, ConfigBundle } from "../../kernel/types.js";
import type { PriceSource } from "../../kernel/openrouter.js";
import type { StatusDocument } from "../../kernel/status-types.js";
import type {
  InitResult,
  StatusOptions,
  StatusResult,
  SteerSource,
} from "./types.js";

/** Creates the tracked config when missing, the goal layout and its intent. */
export async function initGoal(opts: {
  repo: string;
  goal: string;
  intent?: string;
}): Promise<InitResult> {
  const target = resolveLaunchTarget(opts.repo);
  const files = configFilePaths(target);
  const created = !fs.existsSync(files.repo);
  if (created) {
    const repoProbe = await git(target.root, ["rev-parse", "--git-dir"], {
      allowFail: true,
    });
    if (repoProbe.code !== 0) {
      throw new Error(
        `not a git repository or configured workspace: ${target.root}`,
      );
    }
    const head = await git(target.root, ["rev-parse", "--abbrev-ref", "HEAD"], {
      allowFail: true,
    });
    const current = head.code === 0 ? head.stdout.trim() : "";
    const baseBranch = current && current !== "HEAD" ? current : "main";
    await writeTextAtomic(
      files.repo,
      yaml.stringify(repoConfigSchema.parse({ baseBranch })),
    );
  }

  const configs = loadConfigs(target);
  const { paths } = resolveGoalRepos(configs, target, opts.goal);
  const taskTypes = configs.process.taskTypes;
  const store = createArtifactStore(paths, taskTypes);
  await store.ensureLayout();

  const intentPath = path.join(paths.goalDir, "intent.md");
  let intentCreated = false;
  const existing = await store.readFile("intent.md");
  if (existing === null) {
    const text = opts.intent
      ? await readText(path.resolve(opts.intent))
      : `# Goal: ${opts.goal}\n\nDescribe the outcome this goal must reach, its acceptance criteria and any constraints.\n`;
    await store.writeFile("intent.md", text);
    intentCreated = true;
  } else if (opts.intent) {
    const incoming = await readText(path.resolve(opts.intent));
    if (incoming !== existing) {
      throw new Error(
        `intent already exists at ${intentPath}; edit it instead of overwriting it`,
      );
    }
  }

  return {
    goalDir: paths.goalDir,
    repoConfig: files.repo,
    repoConfigCreated: created,
    intentPath,
    intentCreated,
  };
}

/** Derived state only: status reads tasks + records and never launches anything. */
export async function statusGoal(
  repo: string,
  goal: string,
  opts: StatusOptions = {},
): Promise<StatusResult> {
  if (opts.json && opts.yaml)
    throw new Error("status takes either --json or --yaml, not both");
  const target = resolveLaunchTarget(repo);
  const configs = loadConfigs(target, { runConfigPath: opts.runConfig });
  const paths = resolveGoalPaths(configs, target, goal);
  if (!fs.existsSync(paths.goalDir))
    throw new Error(`goal "${goal}" has no directory at ${paths.goalDir}`);
  const taskTypes = configs.process.taskTypes;
  const store = createArtifactStore(paths, taskTypes);
  const records = await store.listRecords();
  const goalLock = readGoalLock(target.root, goal, paths.worktreeRoot);
  const state = derive(
    await store.listTasks(),
    records,
    configs.process.flows,
    devCicdGateCatalog({ store, configs }),
  );
  for (const slug of inFlightSlugs(records, goalLock)) {
    const taskState = state.tasks[slug];
    if (
      taskState &&
      (taskState.status === "pending" || taskState.status === "ready")
    ) {
      state.tasks[slug] = { ...taskState, status: "running" };
    }
  }

  let lastSummary: string | undefined;
  const iterations = (await store.listDir("iterations"))
    .map((name) => Number(name))
    .filter((n) => Number.isInteger(n) && n > 0)
    .sort((a, b) => b - a);
  for (const n of iterations) {
    const rel = summaryRelPath(n);
    if (await store.readFile(rel)) {
      lastSummary = path.join(paths.goalDir, rel);
      break;
    }
  }
  const statusJson = opts.json
    ? await statusTextFor(store, configs, opts.priceSource, goalLock)
    : undefined;
  const statusYaml = opts.yaml
    ? await statusYamlFor(store, configs, opts.priceSource, goalLock)
    : undefined;
  const lastPreflightPass = records.reduce(
    (seq, record) =>
      record.step === PREFLIGHT_PASS_STEP ? Math.max(seq, record.seq) : seq,
    0,
  );
  const preflightWarnings = records
    .filter(
      (r) =>
        r.cause &&
        (r.step === PREFLIGHT_WARNING_STEP ||
          (r.step === PREFLIGHT_REFUSAL_STEP && r.seq > lastPreflightPass)),
    )
    .map((r) => r.cause?.detail ?? "");
  const recordWarnings = duplicateSeqs(records).map(
    (dup) =>
      `duplicate record seq ${dup.seq} shared by ${dup.records
        .map((twin) => recordPath(twin))
        .sort()
        .join(", ")}`,
  );
  const pinWarnings: string[] = [];
  if (isSelfBuildRepo(paths.repoRoot)) {
    const warning = redPromotionWarning();
    if (warning !== undefined) pinWarnings.push(warning);
  }
  return {
    goal,
    state,
    lastSummary,
    goalDir: paths.goalDir,
    preflightWarnings,
    recordWarnings,
    pinWarnings,
    ...(statusJson !== undefined ? { statusJson } : {}),
    ...(statusYaml !== undefined ? { statusYaml } : {}),
  };
}

/** Derives the JSON snapshot from current tasks and records, like plain `status`. */
async function statusTextFor(
  store: ArtifactStore,
  configs: ConfigBundle,
  priceSource: PriceSource | undefined,
  goalLock: GoalLockProbe,
): Promise<string> {
  return renderStatus(
    await deriveStatus(store, configs, priceSource, goalLock),
  );
}

/** The stored snapshot's YAML form, or the one derived now when none exists. */
async function statusYamlFor(
  store: ArtifactStore,
  configs: ConfigBundle,
  priceSource: PriceSource | undefined,
  goalLock: GoalLockProbe,
): Promise<string> {
  const stored = await readStatus(store);
  if (stored !== null)
    return renderStatusYaml(JSON.parse(stored) as StatusDocument);
  return renderStatusYaml(
    await deriveStatus(store, configs, priceSource, goalLock),
  );
}

/** The snapshot without a stored copy: the same derivation a launch writes. */
function deriveStatus(
  store: ArtifactStore,
  configs: ConfigBundle,
  priceSource: PriceSource | undefined,
  goalLock: GoalLockProbe,
): Promise<StatusDocument> {
  return collectStatus({
    store,
    flows: configs.process.flows,
    gateCatalog: devCicdGateCatalog({ store, configs }),
    priceIds: configs.run.priceIds,
    effortLevels: aliasEffortLevels(configs.run),
    priceSource,
    goalLock,
  });
}

export async function readSteerSource(file: string): Promise<SteerSource> {
  const text =
    file === "-" ? await Bun.stdin.text() : await readText(path.resolve(file));
  if (!text.trim()) throw new Error("steer text is empty");
  return { text, source: file === "-" ? "stdin" : path.resolve(file) };
}

/** Atomic maildir drop: write a hidden temp sibling, then rename into the inbox. */
export async function steerGoal(
  repo: string,
  goal: string,
  source: SteerSource,
): Promise<string> {
  const target = resolveLaunchTarget(repo);
  const configs = loadConfigs(target);
  const paths = resolveGoalPaths(configs, target, goal);
  if (!fs.existsSync(paths.goalDir))
    throw new Error(`goal "${goal}" has no directory at ${paths.goalDir}`);
  const taskTypes = configs.process.taskTypes;
  const store = createArtifactStore(paths, taskTypes);
  await store.ensureLayout();

  const hash = crypto
    .createHash("sha256")
    .update(source.text)
    .digest("hex")
    .slice(0, 8);
  const stamp = new Date().toISOString().replace(/[-:.]/g, "");
  const name = `${stamp}-${hash}.md`;
  await store.mailbox.publish(
    name,
    source.text.endsWith("\n") ? source.text : `${source.text}\n`,
  );
  return store.pathOf({ area: "mailbox", rel: `inbox/${name}` });
}
