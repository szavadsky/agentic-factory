import fs from "node:fs";
import path from "node:path";
import {
  fakeVisibleAsk,
  visibleAskText,
} from "../../src/harness/fake/index.js";
import {
  LaunchFolderSession,
  launchIdentityFor,
} from "../../src/kernel/agent/launch-folder.js";
import type { LaunchFolderSessionOptions } from "../../src/kernel/agent/launch-folder-types.js";
import type { KernelRuntime } from "../../src/kernel/types.js";

/** The task-turn variables the launch-folder fixtures share. */
export const implementerVars = {
  task_path: "/g/tasks/a.md",
  report_path: "",
  front_pack: "",
  worktree: "/wt/a",
  resume_note: "",
  setup_command: "none",
  gate_commands: "none",
  base_gates: "not recorded",
  findings: "",
};

/**
 * The launch folder session of a `step` turn, slug `a` for the task steps,
 * unless `opts` says otherwise.
 */
export function launchSession(
  runtime: KernelRuntime,
  {
    step = "implement",
    slug = step === "implement" || step === "review" ? "a" : undefined,
    ...opts
  }: Partial<LaunchFolderSessionOptions> & { slug?: string | undefined } = {},
): LaunchFolderSession {
  const task = slug === undefined ? {} : { slug };
  return new LaunchFolderSession({
    runtime,
    identity: launchIdentityFor(runtime, {
      step,
      ...task,
      architect: "main",
    }),
    step,
    promptName: step === "implement" ? "implementer" : step,
    outcomePath: path.join(
      runtime.paths.recordsDir,
      "00001-i1-a-implement-r1",
      "outcome.yaml",
    ),
    cwd: runtime.paths.goalCheckout,
    meta: { iteration: 1, round: 1, ...task },
    library: runtime.prompts,
    ...opts,
  });
}

/** The outcome path an instruction asks the turn to write. */
export function outcomePathIn(prompt: string): string {
  const match =
    /^- outcome: `([^`]+)`$/m.exec(prompt) ??
    /File `([^`]+)`: one YAML outcome per turn/m.exec(prompt);
  if (!match) throw new Error(`no outcome path in prompt:\n${prompt}`);
  return match[1]!;
}

/** A prepared input well over the off-wire threshold, tagged for assertions. */
export function large(label: string): string {
  return Array.from(
    { length: 40 },
    (_, i) => `- ${label} line ${i} ${"x".repeat(40)}`,
  ).join("\n");
}

/** The launch folder the instruction's opening folder block names. */
export function folderOf(prompt: string): string {
  const match = /Prepared for this turn: `([^`]+)`/.exec(prompt);
  if (!match) throw new Error(`no launch folder pointer in prompt:\n${prompt}`);
  return match[1]!;
}

/** The instruction plus its launch-folder contents: what the agent can read. */
export function promptWithFolder(req: { prompt: string }): string {
  const captured = fakeVisibleAsk(req);
  if (captured !== undefined) return captured;
  return visibleAskText(req.prompt);
}

/** Whether the plan-check follow-up was asked in this turn's prompt. */
export function planCheckFollowUpAsked(req: { prompt: string }): boolean {
  return promptWithFolder(req).includes(
    "## steps/pm/context/plan_checks.md\n\n",
  );
}

/** Remove a temp dir, retrying on Windows EBUSY file-lock flakes. */
export async function cleanup(dir: string): Promise<void> {
  for (let attempt = 0; attempt < 20; attempt++) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      return;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "EBUSY" || attempt === 19) {
        throw err;
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
}

/** Recursively read every file under `dir`, keyed by path relative to `base`. */
export function folderFiles(dir: string, base = dir): Record<string, string> {
  const files: Record<string, string> = {};
  if (!fs.existsSync(dir)) return files;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      Object.assign(files, folderFiles(full, base));
    } else if (entry.isFile()) {
      files[path.relative(base, full)] = fs.readFileSync(full, "utf8");
    }
  }
  return files;
}

/** Ingestion with a custom scout step, whose record a recovery test stages. */
export const STAGED_SCOUT_INGESTION = {
  ingestion: [
    { id: "branch" },
    { id: "front" },
    { id: "scout", prompt: "scout", alias: "pm" },
  ],
};
