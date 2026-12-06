import { dispatch } from "../../src/cli/dispatch.js";
import type { FakeHarness } from "../../src/harness/fake/index.js";
import { testPriceSource } from "./price-source.js";

/** Runs the dispatch CLI in-process with a fake harness, capturing stdout. */
export async function runCli(
  args: string[],
  harness: FakeHarness,
  repoDir: string,
  sleep?: (ms: number) => Promise<void>,
): Promise<{ code: number; out: string }> {
  const original = console.log;
  const lines: string[] = [];
  console.log = (...items: unknown[]) =>
    lines.push(items.map(String).join(" "));
  try {
    const code = await dispatch(args, {
      harnesses: { fake: harness },
      priceSource: testPriceSource(repoDir),
      ...(sleep ? { sleep } : {}),
    });
    return { code, out: lines.join("\n") };
  } finally {
    console.log = original;
  }
}
