import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  ACCEPTANCE_FILE,
  decodeFacts,
  turnFacts,
} from "../../src/kernel/acceptance/facts.js";
import { artifactContextFile } from "../../src/kernel/agent/prepared-context.js";
import { planReviewOutcomeSchema } from "../../src/kernel/types/outcome.js";
import { setupAgentRuntime } from "./agent-runtime-fixtures.js";
import { folderFiles, launchSession } from "./launch-folder-helpers.js";

const WITHHELD = "<records root withheld>";

describe("launch folder record copies", () => {
  it("hands a non-granted step a redacted copy of each record file its ask names", async () => {
    const { root, runtime } = await setupAgentRuntime("factory-launch-copy-");
    const { recordsDir } = runtime.paths;
    const record = path.join(recordsDir, "00001-i1-a-checks-r1");
    fs.mkdirSync(path.join(record, "outcome"), { recursive: true });
    fs.writeFileSync(
      path.join(record, "end.yaml"),
      `log: ${record}/end.yaml\nred: 1\n`,
    );
    fs.writeFileSync(
      path.join(record, "outcome", "checks.yaml"),
      "status: done\n",
    );
    const session = launchSession(runtime, { step: "review", cwd: root });
    const absent = path.join(recordsDir, "00009-i1-a-checks-r1");
    const instruction = session.render(
      `log \`${path.join(record, "end.yaml")}\`, dir ${record}. gone ${absent}; all ${recordsDir}\n`,
      {},
    );
    const copy = path.join(session.stepDir, "records", "00001-i1-a-checks-r1");
    expect(instruction).toContain(
      `log \`${path.join(copy, "end.yaml")}\`, dir ${copy}. `,
    );
    expect(instruction).toContain(`gone ${WITHHELD}`);
    expect(instruction).toContain(`all ${WITHHELD}`);
    expect(instruction).not.toContain(runtime.paths.recordsRoot);
    expect(folderFiles(copy)).toEqual({
      "end.yaml": `log: ${path.join(WITHHELD, "00001-i1-a-checks-r1")}/end.yaml\nred: 1\n`,
      [path.join("outcome", "checks.yaml")]: "status: done\n",
    });
  });

  it("redacts a body an ask references only by its context file path", async () => {
    const { runtime } = await setupAgentRuntime("factory-launch-ref-");
    const session = launchSession(runtime, { step: "review" });
    const file = artifactContextFile(
      session.folderPath,
      "review",
      "dep_findings",
    );
    session.render(`dependency findings: \`${file}\`\n`, {
      dep_findings: `see ${path.join(runtime.paths.recordsRoot, "prior")}`,
    });
    expect(fs.readFileSync(file, "utf8")).toBe(
      `see ${path.join(WITHHELD, "prior")}`,
    );
  });
});

describe("launch folder acceptance facts", () => {
  it("redacts the records root from a non-granted turn's acceptance facts", async () => {
    const { root, runtime } = await setupAgentRuntime(
      "factory-launch-redact-facts-",
    );
    runtime.paths.recordsRoot = path.join(root, ".records");
    runtime.paths.recordsDir = path.join(runtime.paths.recordsRoot, "goal");
    const cited = path.join(runtime.paths.recordsDir, "00001", "outcome.yaml");
    const facts = await turnFacts(runtime, {
      step: "planreturn",
      expectation: "any",
      checks: [
        {
          kind: "plan-return",
          findings: planReviewOutcomeSchema.parse({
            technical: [
              {
                planLine: cited,
                finding: `see ${cited}\n.records/goal/00001/outcome.yaml`,
              },
            ],
          }),
        },
      ],
    });
    const session = launchSession(runtime, { step: "planreturn", facts });
    session.render("ask\n", {});
    const stored = fs.readFileSync(
      path.join(session.stepDir, ACCEPTANCE_FILE),
      "utf8",
    );
    expect(stored).not.toContain(runtime.paths.recordsRoot);
    const [check] = decodeFacts(stored).checks;
    expect(
      check?.kind === "plan-return" && check.findings.technical[0]?.finding,
    ).toBe(
      `see ${path.join(WITHHELD, "goal", "00001", "outcome.yaml")}\n.records/goal/00001/outcome.yaml`,
    );
  });
});
