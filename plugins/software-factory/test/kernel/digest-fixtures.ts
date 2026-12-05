import type { FakeHarness } from "../../src/harness/fake/index.js";
import type { KernelRuntime } from "../../src/kernel/types.js";
import { makeTestEnv } from "./test-env.js";

export function runtimeFor(fake: FakeHarness, root: string): KernelRuntime {
  return makeTestEnv(root, {
    fake,
    aliases: { digest: { harness: "fake", model: "fake-digest" } },
  });
}
