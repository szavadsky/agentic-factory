import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import { promptProseProblems } from "../../scripts/prompt-prose-lint.js";
import { makeTmp, writeTmpFile } from "../helpers/tmp.js";

let root: string;

beforeEach(() => {
  root = makeTmp("factory-prompt-prose-lint-");
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe("promptProseProblems", () => {
  it("flags second-person agent prose and inline prompt-sink prose in src/", () => {
    writeTmpFile(
      root,
      "src/kernel/bad-pm.ts",
      'export function note() { return "You are the reviewer. Answer approve or changes."; }\n',
    );
    writeTmpFile(
      root,
      "src/kernel/bad-inject.ts",
      'export async function inject(steerSession: (m: string) => Promise<void>) { await steerSession("A steer arrived while running. Handle it right now."); }\n',
    );

    const problems = promptProseProblems(root);
    expect(problems).toHaveLength(2);
    expect(problems[0]).toContain("src/kernel/bad-inject.ts:1");
    expect(problems[1]).toContain("src/kernel/bad-pm.ts:1");
  });

  it("flags multi-sentence prose passed to repair or runHarness message", () => {
    writeTmpFile(
      root,
      "src/kernel/bad-repair.ts",
      'export const vars = { repair: "Re-read the plan carefully. Fix every broken import before replying." };\n',
    );
    writeTmpFile(
      root,
      "src/cli/bad-dispatch.ts",
      'export function run(runHarness: (opts: { message: string }) => void) { runHarness({ message: "Open the assignment file. Follow every instruction until done." }); }\n',
    );

    const problems = promptProseProblems(root);
    expect(problems).toHaveLength(2);
    expect(problems[0]).toContain("src/cli/bad-dispatch.ts:1");
    expect(problems[1]).toContain("src/kernel/bad-repair.ts:1");
  });

  it("scans paths the former skip list exempted", () => {
    writeTmpFile(
      root,
      "src/kernel/context-pack/bad.ts",
      'export const NOTE = "This is the last call: make the gates green.";\n',
    );
    writeTmpFile(
      root,
      "src/kernel/summary/bad.ts",
      'export const NOTE = "You are the reviewer. Answer approve or changes.";\n',
    );

    const problems = promptProseProblems(root);
    expect(problems).toHaveLength(2);
    expect(problems[0]).toContain("src/kernel/context-pack/bad.ts:1");
    expect(problems[1]).toContain("src/kernel/summary/bad.ts:1");
  });
});

describe("promptProseProblems filtering and allowlist", () => {
  it("ignores errors, causes, console output, schema descriptions, and registry docs", () => {
    writeTmpFile(
      root,
      "src/kernel/safe.ts",
      [
        'export function fail() { throw new Error("You are not allowed to run on this branch."); }',
        'export function log() { console.error("Your assignment failed before launch."); }',
        "export const schema = { describe: (s: string) => s };",
        'schema.describe("You are the target alias.");',
      ].join("\n"),
    );
    writeTmpFile(
      root,
      "src/kernel/prompt-var-registry.ts",
      'export const PROMPT_VARS = [{ name: "repair", level: "turn", meaning: "You are the repair turn.", sample: "" }];\n',
    );
    writeTmpFile(
      root,
      "src/kernel/prompt-var-registry/turn.ts",
      'export const TURN_PROMPT_VARS = [{ name: "repair", level: "turn", meaning: "You are the repair turn.", sample: "" }];\n',
    );

    expect(promptProseProblems(root)).toEqual([]);
  });

  it("honours allowlist entries and reports stale ones", () => {
    writeTmpFile(
      root,
      "config/prompt-prose-allowlist.json",
      JSON.stringify({
        "src/kernel/legacy.ts": "temporary",
        "src/kernel/gone.ts": "removed",
      }),
    );
    writeTmpFile(
      root,
      "src/kernel/legacy.ts",
      'export const NOTE = "This is the last call: make the gates green.";\n',
    );

    expect(promptProseProblems(root)).toEqual([
      'prompt prose lint: stale allowlist entry "src/kernel/gone.ts" in config/prompt-prose-allowlist.json',
    ]);
  });
});
