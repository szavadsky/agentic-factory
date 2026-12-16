import type { FakeHarness } from "../../src/harness/fake/index.js";
import type { KernelRuntime } from "../../src/kernel/types.js";
import { makeTestEnv } from "./test-env.js";

export function runtimeFor(fake: FakeHarness, root: string): KernelRuntime {
  return makeTestEnv(root, {
    fake,
    aliases: { digest: { harness: "fake", model: "fake-digest" } },
  });
}

export interface DigestCostRow {
  role: string;
  alias: string;
  costUsd: number | undefined;
  unpricedTurns: number;
}

/** Reads the script-written cost table, not the scout's appended prose. */
export function digestCostRows(text: string): DigestCostRow[] {
  const section = text
    .split("## Cost and turns by role")[1]!
    .split("\n## ")[0]!;
  return section
    .split("\n")
    .filter(
      (line) =>
        line.startsWith("| ") &&
        !line.startsWith("| role ") &&
        !line.startsWith("| (none)"),
    )
    .map((line) => {
      const cells = line
        .slice(1, -1)
        .split(" | ")
        .map((cell) => cell.trim());
      const cost = cells[6]!;
      const dollars = /^\$([\d.]+)/.exec(cost)?.[1];
      const unpriced = /^.*?(\d+) unpriced turn/.exec(cost)?.[1];
      return {
        role: cells[0]!,
        alias: cells[1]!,
        costUsd: dollars === undefined ? undefined : Number(dollars),
        unpricedTurns: unpriced === undefined ? 0 : Number(unpriced),
      };
    });
}
