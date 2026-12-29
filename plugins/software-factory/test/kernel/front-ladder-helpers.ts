import { expect } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { dispatch } from "../../src/cli/dispatch.js";
import {
  type FakeTurnHandler,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { contextPackRelPath } from "../../src/kernel/context-pack.js";
import type { KernelRuntime } from "../../src/kernel/types.js";
import { type E2EGoal, simpleTask, writeTask } from "./e2e-helpers.js";
import { makeRuntime } from "./s2-helpers.js";
import { outcome } from "./test-env.js";

/** The goal's store for a scripted turn of a launch that owns its own runtime. */
export function goalRuntime(goal: E2EGoal): () => Promise<KernelRuntime> {
  return () =>
    makeRuntime(goal.repo, "demo", {}, { prepareIntegrationCheckout: false });
}

export function writeClass(goal: E2EGoal, text: string): void {
  fs.writeFileSync(path.join(goal.goalDir, "class.yaml"), text, "utf8");
}

/** A front-authored pack at the path the launch hands a front-run class. */
export function writePack(
  goal: E2EGoal,
  text = "# Front pack\n\n- the change touches one file\n",
): string {
  const file = path.join(goal.goalDir, contextPackRelPath(1));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, "utf8");
  return file;
}

export function trivialFront(goal: E2EGoal, slug: string): FakeTurnHandler {
  return (req, ctx) => {
    writePack(goal);
    writeClass(goal, `class: trivial\nslug: ${slug}\n`);
    writeTask(
      goal.goalDir,
      simpleTask(slug, `${slug}.txt`, {
        flow: "just-implement",
        body: `Create ${slug}.txt.`,
      }),
    );
    ctx.writeOutcome(outcome({ summary: "classified trivial" }));
    return fakeTurnResult(req);
  };
}

/** The `factory status` output, with console.log captured. */
export async function statusLine(goal: E2EGoal): Promise<string> {
  const lines: string[] = [];
  const original = console.log;
  console.log = (...args: unknown[]) => lines.push(args.map(String).join(" "));
  try {
    expect(
      await dispatch(["status", "--repo", goal.repo.dir, "--goal", "demo"]),
    ).toBe(0);
  } finally {
    console.log = original;
  }
  return lines.join("\n");
}
