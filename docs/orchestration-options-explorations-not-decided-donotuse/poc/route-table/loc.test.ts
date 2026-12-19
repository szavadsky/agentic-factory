import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";

function lines(rel: string): number {
  const text = fs.readFileSync(path.resolve(import.meta.dir, rel), "utf8");
  if (text.length === 0) return 0;
  return text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
}

describe("LOC", () => {
  it("prints engine + rules + tables + adapter against reducer and sibling", () => {
    const parts = {
      engine: lines("engine.ts"),
      rules: lines("rules.ts"),
      tables: lines("tables.ts"),
      adapter: lines("adapter.ts"),
    };
    const total = Object.values(parts).reduce((a, b) => a + b, 0);
    const fold = lines("fold.ts");
    const reusedClassifier = lines("../task-statechart/classify.ts");
    console.log(
      `[loc] engine=${parts.engine} rules=${parts.rules} tables=${parts.tables} adapter=${parts.adapter} total=${total} ` +
        `reducer=2845 sibling=3254 ` +
        `(foldSession=${fold} reusedSiblingClassifier=${reusedClassifier} totalWithReusedClassifier=${total + reusedClassifier})`,
    );
    expect(total).toBeLessThan(2845);
  });
});
