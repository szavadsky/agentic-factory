/** Fixtures shared by the PM turn-reconciliation and PM scope tests. */

import fs from "node:fs";
import path from "node:path";
import { FakeHarness } from "../../src/harness/fake/index.js";
import { derive } from "../../src/kernel/derive.js";
import { runPm } from "../../src/kernel/pm.js";
import { parseTaskFile } from "../../src/kernel/tasks.js";
import type { KernelRuntime } from "../../src/kernel/types.js";
import { makeTmp } from "../helpers/tmp.js";
import { withKernelRoleFallbacks } from "./fake-defaults.js";
import { makeTestEnv } from "./test-env.js";

export function pmRuntimeFor(fake: FakeHarness, root: string): KernelRuntime {
  return makeTestEnv(root, {
    fake,
    aliases: { pm: { harness: "fake", model: "fake-pm" } },
  });
}

export async function pmSetup(): Promise<{
  root: string;
  runtime: KernelRuntime;
  fake: FakeHarness;
  planPath: string;
}> {
  const root = makeTmp("factory-pm-");
  const fake = withKernelRoleFallbacks(new FakeHarness({ id: "fake" }));
  const runtime = pmRuntimeFor(fake, root);
  await runtime.store.ensureLayout();
  const planPath = path.join(runtime.store.goalDir, "plan.md");
  fs.writeFileSync(planPath, "# Plan\n\n## alpha\nCreate alpha.\n", "utf8");
  return { root, runtime, fake, planPath };
}

/** `chain` names the aliases after `pm`; each gets `fake-<name>` as its model. */
export async function pmLadderSetup(chain: string[]) {
  const base = await pmSetup();
  let from = "pm";
  for (const alias of chain) {
    base.runtime.configs.run.aliases[alias] = {
      harness: "fake",
      model: `fake-${alias}`,
    };
    base.runtime.configs.run.aliases[from]!.escalateTo = alias;
    from = alias;
  }
  return base;
}

/** The graph finding a task file raises when it names a dep nothing declares. */
export const pmBaselineFinding = (slug: string, dep: string): string =>
  `task "${slug}" depends on missing task or milestone "${dep}"`;

export function pmWriteTaskText(runtime: KernelRuntime, text: string): void {
  fs.writeFileSync(
    path.join(runtime.store.tasksDir, `${/^slug:\s*(\S+)/m.exec(text)![1]}.md`),
    text,
    "utf8",
  );
}

export function taskFilePath(runtime: KernelRuntime, slug: string): string {
  return path.join(runtime.store.tasksDir, `${slug}.md`);
}

export function readTaskFile(runtime: KernelRuntime, slug: string) {
  return parseTaskFile(
    fs.readFileSync(taskFilePath(runtime, slug), "utf8"),
    slug,
    runtime.configs.process.taskTypes,
  );
}

/** Run one PM turn for `iteration` from the tasks and records in the store. */
export async function runIterPm(
  runtime: KernelRuntime,
  iteration: number,
  cwd: string,
) {
  return runPm(runtime, {
    iteration,
    state: derive(
      await runtime.store.listTasks(),
      await runtime.store.listRecords(),
    ),
    cwd,
  });
}

export async function pmValidateRejections(
  runtime: KernelRuntime,
): Promise<string[]> {
  return (await runtime.store.listRecords())
    .filter((rec) => rec.step === "pm-validate" && rec.ok === false)
    .map((rec) => JSON.stringify(rec));
}
