import { FakeHarness } from "../../src/harness/fake/index.js";
import type { KernelRuntime } from "../../src/kernel/types.js";
import { makeTmp } from "../helpers/tmp.js";
import { makeTestEnv } from "./test-env.js";

/** The direct-runtime fixture the agent-turn and glitch-turn suites share. */
export function runtimeFor(fake: FakeHarness, root: string): KernelRuntime {
  return makeTestEnv(root, {
    fake,
    aliases: {
      architect: { harness: "fake", model: "fake-architect" },
      pm: { harness: "fake", model: "fake-pm" },
      implementer: { harness: "fake", model: "fake-implementer" },
      reviewer: { harness: "fake", model: "fake-reviewer" },
      steward: { harness: "fake", model: "fake-steward" },
      "plan-checker": { harness: "fake", model: "fake-check" },
      intent: { harness: "fake", model: "fake-intent" },
      "plan-reviewer": { harness: "fake", model: "fake-plan-review" },
      "pack-preparer": { harness: "fake", model: "fake-pack-prep" },
      front: { harness: "fake", model: "fake-front" },
    },
  });
}

export async function setupAgentRuntime(prefix = "factory-agent-") {
  const root = makeTmp(prefix);
  const fake = new FakeHarness({ id: "fake" });
  const runtime = runtimeFor(fake, root);
  await runtime.store.ensureLayout();
  return { root, fake, runtime };
}
