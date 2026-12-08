/** Fixtures shared by the stall-PM zero-merge and ladder-baseline tests. */

import fs from "node:fs";
import path from "node:path";
import { FakeHarness, fakeTurnIdentity } from "../../src/harness/fake/index.js";
import { derive } from "../../src/kernel/derive.js";
import { scriptMeta } from "../../src/kernel/record.js";
import { withKernelRoleFallbacks } from "./fake-defaults.js";
import { cause, task } from "./helpers.js";
import { makeRuntime, setupFlowRepo } from "./s2-helpers.js";

export function stallSetup(opts: { process?: Record<string, unknown> } = {}) {
  const { repo, goal } = setupFlowRepo({
    limits: {},
    ...(opts.process !== undefined ? { process: opts.process } : {}),
  });
  const harness = withKernelRoleFallbacks(new FakeHarness({ id: "fake" }));
  return { repo, goal, harness };
}

export const ALPHA_BODY = "Write alpha.txt.\nDone when: alpha.txt holds alpha.";

export function pmCalls(harness: FakeHarness): number {
  return harness.calls.filter((call) => fakeTurnIdentity(call).step === "pm")
    .length;
}

export async function stallFixture(
  slugs: string[],
  parkCause: (slug: string) => string = (slug) => `blocked: ${slug} stuck`,
) {
  const { repo, goal } = setupFlowRepo({
    limits: {},
  });
  const harness = withKernelRoleFallbacks(new FakeHarness({ id: "fake" }));
  const runtime = await makeRuntime(repo, goal, { fake: harness });
  fs.writeFileSync(
    path.join(runtime.store.goalDir, "plan.md"),
    "# Plan\n",
    "utf8",
  );
  for (const slug of slugs) {
    await runtime.store.writeTask(
      task(slug, {
        scope: [`${slug}.txt`],
        body: `Do ${slug}.\nDone when: ${slug} works.`,
      }),
    );
    await runtime.store.appendRecord(
      scriptMeta(1, "park", { slug, round: 1 }),
      { ok: true, cause: cause(parkCause(slug)) },
    );
  }
  const state = derive(
    await runtime.store.listTasks(),
    await runtime.store.listRecords(),
    runtime.configs.process.flows,
  );
  return { repo, runtime, harness, state };
}
