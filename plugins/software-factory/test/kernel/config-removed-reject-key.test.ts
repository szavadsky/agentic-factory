import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { loadConfigs } from "../../src/kernel/config.js";
import { makeTmp } from "../helpers/tmp.js";

function tmpRepo(): string {
  return makeTmp("factory-config-removed-key-");
}

function writeWithRejectKey(root: string, stepId: string): void {
  const lines = [
    "flows:",
    "  bounded:",
    "    steps:",
    "      - id: implement",
    "        prompt: implementer",
    "        alias: implementer",
  ];
  if (stepId === "implement") lines.push("        rejectStrikes: 1");
  lines.push(
    "      - id: review",
    "        prompt: reviewer",
    "        alias: reviewer",
    "        review: true",
  );
  if (stepId === "review") lines.push("        rejectStrikes: 1");
  lines.push(
    "      - id: adjudicate",
    "        prompt: adjudicator",
    "        alias: reviewer",
    "        adjudicate: all",
  );
  if (stepId === "adjudicate") lines.push("        rejectStrikes: 1");
  lines.push("");
  fs.mkdirSync(path.join(root, ".factory"), { recursive: true });
  fs.writeFileSync(path.join(root, ".factory/process.yaml"), lines.join("\n"));
}

describe("config removed rejectStrikes key", () => {
  it("fails validation naming rejectStrikes on every step kind", () => {
    for (const stepId of ["implement", "review", "adjudicate"]) {
      const root = tmpRepo();
      try {
        writeWithRejectKey(root, stepId);
        expect(() => loadConfigs(root)).toThrow(/rejectStrikes/);
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    }
  });
});
