import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { loadConfigs } from "../../src/kernel/config.js";
import { DEFAULT_REJECT_STRIKES } from "../../src/kernel/reject-strikes-default.js";
import { makeTmp } from "../helpers/tmp.js";

function tmpRepo(): string {
  return makeTmp("factory-config-reject-");
}

function writeBounded(root: string, pairs: Array<[string, number]>): void {
  const strikesByStep = new Map(pairs);
  const lines: string[] = [
    "flows:",
    "  bounded:",
    "    steps:",
    "      - id: implement",
    "        prompt: implementer",
    "        alias: implementer",
  ];
  if (strikesByStep.has("implement")) {
    lines.push(`        rejectStrikes: ${strikesByStep.get("implement")}`);
  }
  lines.push(
    "      - id: review",
    "        prompt: reviewer",
    "        alias: reviewer",
    "        review: true",
  );
  if (strikesByStep.has("review")) {
    lines.push(`        rejectStrikes: ${strikesByStep.get("review")}`);
  }
  lines.push(
    "      - id: adjudicate",
    "        prompt: adjudicator",
    "        alias: reviewer",
    "        adjudicate: all",
  );
  if (strikesByStep.has("adjudicate")) {
    lines.push(`        rejectStrikes: ${strikesByStep.get("adjudicate")}`);
  }
  lines.push("");
  fs.mkdirSync(path.join(root, ".factory"), { recursive: true });
  fs.writeFileSync(path.join(root, ".factory/process.yaml"), lines.join("\n"));
}

describe("config reject strikes", () => {
  it("parses rejectStrikes on every step kind, defaults to two, refuses 0", () => {
    const all = tmpRepo();
    writeBounded(all, [
      ["implement", 2],
      ["review", 3],
      ["adjudicate", 1],
    ]);
    const steps = loadConfigs(all).process.flows.bounded!.steps;
    expect(steps[0]!.rejectStrikes).toBe(2);
    expect(steps[1]!.rejectStrikes).toBe(3);
    expect(steps[2]!.rejectStrikes).toBe(1);
    expect(DEFAULT_REJECT_STRIKES).toBe(2);
    const onlyReview = tmpRepo();
    writeBounded(onlyReview, [["review", 3]]);
    const unset = loadConfigs(onlyReview).process.flows.bounded!.steps;
    expect(unset[0]!.rejectStrikes).toBeUndefined();
    expect(unset[2]!.rejectStrikes).toBeUndefined();
    const bad = tmpRepo();
    writeBounded(bad, [["review", 0]]);
    expect(() => loadConfigs(bad)).toThrow(/rejectStrikes/);
    for (const root of [all, onlyReview, bad])
      fs.rmSync(root, { recursive: true, force: true });
  });
});
