/**
 * CI workflow lint: the shipped `.github/workflows/ci.yml` runs actionlint
 * first, covers Linux (with/without bwrap) and macOS, and runs existing gate
 * scripts in every job.
 */

import fs from "node:fs";
import path from "node:path";
import { parse as parseYaml } from "yaml";

const WORKFLOW_REL = ".github/workflows/ci.yml";
const GATE_SCRIPT_REL = "plugins/software-factory/scripts/gates.sh";
const KNOWN_GATES = new Set([
  "typecheck",
  "tests",
  "format",
  "lint",
  "schema",
  "schema-validation",
  "all",
]);

interface WorkflowStep {
  name?: string;
  uses?: string;
  run?: string;
}

interface MatrixEntry {
  os?: string;
  bwrap?: boolean;
}

interface WorkflowJob {
  needs?: string | string[];
  "runs-on"?: string;
  strategy?: {
    matrix?: {
      include?: MatrixEntry[];
    };
  };
  steps?: WorkflowStep[];
}

interface WorkflowDoc {
  jobs?: Record<string, WorkflowJob>;
}

function asWorkflowRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  return value as Record<string, unknown>;
}

function needsList(job: WorkflowJob): string[] {
  if (typeof job.needs === "string") return [job.needs];
  if (Array.isArray(job.needs)) {
    return job.needs.filter((item): item is string => typeof item === "string");
  }
  return [];
}

function isCheckoutStep(step: WorkflowStep): boolean {
  return (
    typeof step.uses === "string" && step.uses.startsWith("actions/checkout")
  );
}

function runsActionlint(step: WorkflowStep): boolean {
  if (typeof step.uses === "string" && step.uses.includes("actionlint")) {
    return true;
  }
  return typeof step.run === "string" && /\bactionlint\b/.test(step.run);
}

function gateCallsInRun(
  script: string,
): Array<{ path: string; gate?: string }> {
  const calls: Array<{ path: string; gate?: string }> = [];
  for (const rawLine of script.split("\n")) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const match =
      /(?:^|\s)(plugins\/software-factory\/scripts\/[^\s"']+\.(?:sh|ts))(?:\s+(.*))?$/.exec(
        line,
      );
    if (!match?.[1]) continue;
    const args = (match[2] ?? "").trim().split(/\s+/).filter(Boolean);
    calls.push({
      path: match[1],
      gate: match[1] === GATE_SCRIPT_REL ? args[1] : undefined,
    });
  }
  return calls;
}

function jobGateProblems(
  jobId: string,
  job: WorkflowJob,
  resolveFile: (rel: string) => string | undefined,
): string[] {
  const steps = Array.isArray(job.steps) ? job.steps : [];
  const calls = steps.flatMap((step) =>
    typeof step.run === "string" ? gateCallsInRun(step.run) : [],
  );
  if (calls.length === 0) {
    return [`job "${jobId}" does not run an existing gate script`];
  }
  const problems: string[] = [];
  for (const call of calls) {
    const resolved = resolveFile(call.path);
    if (!resolved || !fs.existsSync(resolved)) {
      problems.push(`job "${jobId}" references missing script "${call.path}"`);
      continue;
    }
    if (
      call.path === GATE_SCRIPT_REL &&
      (call.gate === undefined || !KNOWN_GATES.has(call.gate))
    ) {
      problems.push(
        `job "${jobId}" invokes ${GATE_SCRIPT_REL} with unknown gate "${call.gate ?? ""}"`,
      );
    }
  }
  return problems;
}

function actionlintProblems(jobs: Record<string, WorkflowJob>): string[] {
  const entries = Object.entries(jobs);
  const roots = entries.filter(([, job]) => needsList(job).length === 0);
  if (roots.length !== 1) {
    return [
      `expected exactly one initial job without needs; found ${roots.length}`,
    ];
  }
  const [rootId, rootJob] = roots[0] ?? [];
  if (!rootId || !rootJob) return ["missing initial job"];
  const steps = Array.isArray(rootJob.steps) ? rootJob.steps : [];
  const nonCheckout = steps.filter((step) => !isCheckoutStep(step));
  const firstCiStep = nonCheckout[0];
  if (!firstCiStep || !runsActionlint(firstCiStep)) {
    return [`initial job "${rootId}" must run actionlint as its first CI step`];
  }
  return [];
}

function matrixProblems(jobs: Record<string, WorkflowJob>): string[] {
  const matrixJobs = Object.values(jobs).filter(
    (job) => (job.strategy?.matrix?.include?.length ?? 0) > 0,
  );
  const entries = matrixJobs.flatMap(
    (job) => job.strategy?.matrix?.include ?? [],
  );
  const hasLinuxBwrap = entries.some(
    (entry) => entry.os === "ubuntu-latest" && entry.bwrap === true,
  );
  const hasLinuxNoBwrap = entries.some(
    (entry) => entry.os === "ubuntu-latest" && entry.bwrap === false,
  );
  const hasMacos = entries.some((entry) => entry.os === "macos-latest");
  const problems: string[] = [];
  if (!hasLinuxBwrap) problems.push("matrix is missing Linux with bwrap leg");
  if (!hasLinuxNoBwrap) {
    problems.push("matrix is missing Linux without bwrap leg");
  }
  if (!hasMacos) problems.push("matrix is missing macOS leg");
  const steps = matrixJobs.flatMap((job) => job.steps ?? []);
  const installsBwrap = steps.some(
    (step) => typeof step.run === "string" && step.run.includes("bubblewrap"),
  );
  const checksNoBwrap = steps.some(
    (step) =>
      typeof step.run === "string" && step.run.includes("command -v bwrap"),
  );
  if (hasLinuxBwrap && !installsBwrap) {
    problems.push("matrix job does not install bwrap for the bwrap leg");
  }
  if (hasLinuxNoBwrap && !checksNoBwrap) {
    problems.push(
      "matrix job does not ensure bwrap is absent on the non-bwrap leg",
    );
  }
  return problems;
}

/** Structural problems in a parsed workflow document. */
export function workflowProblems(
  raw: unknown,
  resolveFile: (rel: string) => string | undefined,
): string[] {
  const doc = asWorkflowRecord(raw) as WorkflowDoc | undefined;
  const jobs = doc ? asWorkflowRecord(doc.jobs) : undefined;
  if (!jobs || Object.keys(jobs).length === 0) {
    return ["workflow defines no jobs"];
  }
  const typedJobs = jobs as Record<string, WorkflowJob>;
  const problems = [
    ...actionlintProblems(typedJobs),
    ...matrixProblems(typedJobs),
  ];
  for (const [jobId, job] of Object.entries(typedJobs)) {
    problems.push(...jobGateProblems(jobId, job, resolveFile));
  }
  return problems;
}

/** Problems in the tree's shipped CI workflow; none when the tree has none. */
export function ciWorkflowProblems(treeRoot: string): string[] {
  const file = path.join(treeRoot, WORKFLOW_REL);
  if (!fs.existsSync(file)) return [];
  let parsed: unknown;
  try {
    parsed = parseYaml(fs.readFileSync(file, "utf8"));
  } catch (error) {
    return [`ci workflow lint: ${WORKFLOW_REL}: ${(error as Error).message}`];
  }
  const resolveFile = (rel: string): string | undefined => {
    const candidate = path.join(treeRoot, rel);
    return fs.existsSync(candidate) ? candidate : undefined;
  };
  return workflowProblems(parsed, resolveFile).map(
    (problem) => `ci workflow lint: ${WORKFLOW_REL}: ${problem}`,
  );
}
