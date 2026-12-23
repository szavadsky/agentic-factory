/** Goal fixtures of the PM delta-hydration tests. */

import fs from "node:fs";
import path from "node:path";
import { FakeHarness } from "../../src/harness/fake/index.js";
import type { Caps } from "../../src/harness/types.js";
import { derive } from "../../src/kernel/derive.js";
import { parseTaskFile } from "../../src/kernel/tasks.js";
import type {
  KernelRuntime,
  State,
  TaskStatus,
} from "../../src/kernel/types.js";
import { makeTmp } from "../helpers/tmp.js";
import { simpleTask } from "./e2e-helpers.js";
import { withKernelRoleFallbacks } from "./fake-defaults.js";
import { makeTestEnv } from "./test-env.js";

function runtimeFor(fake: FakeHarness, root: string): KernelRuntime {
  return makeTestEnv(root, {
    fake,
    aliases: { pm: { harness: "fake", model: "fake-pm" } },
  });
}

export async function setup(caps?: Partial<Caps>): Promise<{
  root: string;
  runtime: KernelRuntime;
  fake: FakeHarness;
  planPath: string;
}> {
  const root = makeTmp("factory-pm-delta-");
  const fake = withKernelRoleFallbacks(
    new FakeHarness({ id: "fake", ...(caps ? { caps } : {}) }),
  );
  const runtime = runtimeFor(fake, root);
  await runtime.store.ensureLayout();
  fs.mkdirSync(path.join(runtime.store.goalDir, "epics"), { recursive: true });
  const planPath = path.join(runtime.store.goalDir, "plan.md");
  fs.writeFileSync(planPath, "# Plan\n\n- alpha — Create alpha.\n", "utf8");
  await writeTask(runtime, taskText("alpha"));
  return { root, runtime, fake, planPath };
}

export async function writeTask(
  runtime: KernelRuntime,
  text: string,
): Promise<void> {
  const slug = /^slug:\s*(\S+)/m.exec(text)![1]!;
  await runtime.store.writeTask(parseTaskFile(text, slug));
}

/** A state carrying only the given task statuses; every other field derives empty. */
export function stateWith(statuses: Record<string, TaskStatus>): State {
  const base = derive([], []);
  const tasks: State["tasks"] = {};
  for (const [slug, status] of Object.entries(statuses)) {
    tasks[slug] = {
      status,
      turns: 0,
      round: 1,
      launches: {},
      kind: "development",
      flow: "implement-review",
      phase: "implement",
    };
  }
  return { ...base, tasks };
}

export async function pmRecords(runtime: KernelRuntime) {
  return (await runtime.store.listRecords()).filter(
    (record) => record.step === "pm",
  );
}

export function taskText(slug: string, deps: string[] = []): string {
  return simpleTask(slug, `${slug}.txt`, { deps });
}
