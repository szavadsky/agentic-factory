import fs from "node:fs";
import path from "node:path";
import {
  type FakeTurnHandler,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { outcome } from "./test-env.js";

/** A turn that writes `file` in the checkout and reports `summary`. */
export function writeFileTurn(file: string, summary: string): FakeTurnHandler {
  return (req, ctx) => {
    fs.writeFileSync(path.join(req.cwd!, file), `${file}\n`, "utf8");
    ctx.writeOutcome(
      outcome({
        ending: { ending: "integrate" },
        summary,
        changeSummary: `add ${file}`,
      }),
    );
    return fakeTurnResult(req);
  };
}

/** The graph finding a task file raises when it names a dep nothing declares. */
export function missingDepFinding(slug: string, dep: string): string {
  return `task "${slug}" depends on missing task or milestone "${dep}"`;
}
