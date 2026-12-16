import fs from "node:fs";
import { fakeVisibleAsk } from "../../src/harness/fake/index.js";

/** The task-turn variables the turn-map fixtures share. */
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

/** A prepared input well over the off-wire threshold, tagged for assertions. */
export function large(label: string): string {
  return Array.from(
    { length: 40 },
    (_, i) => `- ${label} line ${i} ${"x".repeat(40)}`,
  ).join("\n");
}

/** The map path the instruction's opening pointer names. */
export function mapPathOf(prompt: string): string {
  const match = /Context map prepared for you: `([^`]+)`/.exec(prompt);
  if (!match) throw new Error(`no context map pointer in prompt:\n${prompt}`);
  return match[1]!;
}

/** The instruction plus its turn-map contents: what the agent can read. */
export function promptWithMap(req: { prompt: string }): string {
  const captured = fakeVisibleAsk(req);
  if (captured !== undefined) return captured;
  const pointer = /Context map prepared for you: `([^`]+)`/.exec(req.prompt);
  if (!pointer) return req.prompt;
  try {
    return `${req.prompt}\n${fs.readFileSync(pointer[1]!, "utf8")}`;
  } catch {
    return req.prompt;
  }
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
