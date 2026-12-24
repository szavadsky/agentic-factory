import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { FakeHarness } from "../../src/harness/fake/index.js";
import {
  LaunchFolderSession,
  launchIdentityFor,
} from "../../src/kernel/agent/launch-folder.js";
import {
  ACCEPTANCE_FILE,
  decodeFacts,
  turnFacts,
} from "../../src/kernel/acceptance/facts.js";
import { artifactContextFile } from "../../src/kernel/agent/prepared-context.js";
import { planReviewOutcomeSchema } from "../../src/kernel/types/outcome.js";
import { makeTmp } from "../helpers/tmp.js";
import { runtimeFor } from "./agent-runtime-fixtures.js";
import { cleanup, folderFiles } from "./launch-folder-helpers.js";

describe("launch folder record copies", () => {
  it("hands a non-granted step a redacted copy of each record file its ask names", async () => {
    const root = makeTmp("factory-launch-copy-");
    try {
      const runtime = runtimeFor(new FakeHarness({ id: "fake" }), root);
      const record = path.join(
        runtime.paths.recordsDir,
        "00001-i1-a-checks-r1",
      );
      fs.mkdirSync(path.join(record, "outcome"), { recursive: true });
      fs.writeFileSync(
        path.join(record, "end.yaml"),
        `log: ${record}/end.yaml\nred: 1\n`,
      );
      fs.writeFileSync(
        path.join(record, "outcome", "checks.yaml"),
        "status: done\n",
      );
      const session = new LaunchFolderSession({
        runtime,
        identity: launchIdentityFor(runtime, { step: "review", slug: "a" }),
        step: "review",
        promptName: "reviewer",
        outcomePath: path.join(
          runtime.paths.recordsDir,
          "00002-i1-a-review-r1",
          "outcome.yaml",
        ),
        cwd: root,
        meta: { iteration: 1, slug: "a", round: 1 },
        library: runtime.prompts,
      });
      const absent = path.join(
        runtime.paths.recordsDir,
        "00009-i1-a-checks-r1",
      );
      const instruction = session.render(
        `log \`${path.join(record, "end.yaml")}\`, dir ${record}. gone ${absent}; all ${runtime.paths.recordsDir}\n`,
        {},
      );
      const copy = path.join(
        session.stepDir,
        "records",
        "00001-i1-a-checks-r1",
      );
      expect(instruction).toContain(
        `log \`${path.join(copy, "end.yaml")}\`, dir ${copy}. `,
      );
      expect(instruction).toContain("gone <records root withheld>");
      expect(instruction).toContain("all <records root withheld>");
      expect(instruction).not.toContain(runtime.paths.recordsRoot);
      expect(folderFiles(copy)).toEqual({
        "end.yaml": `log: ${path.join("<records root withheld>", "00001-i1-a-checks-r1")}/end.yaml\nred: 1\n`,
        [path.join("outcome", "checks.yaml")]: "status: done\n",
      });
    } finally {
      await cleanup(root);
    }
  });

  it("redacts a body an ask references only by its context file path", async () => {
    const root = makeTmp("factory-launch-ref-");
    try {
      const runtime = runtimeFor(new FakeHarness({ id: "fake" }), root);
      const session = new LaunchFolderSession({
        runtime,
        identity: launchIdentityFor(runtime, { step: "review", slug: "a" }),
        step: "review",
        promptName: "reviewer",
        outcomePath: path.join(
          runtime.paths.recordsDir,
          "00002-i1-a-review-r1",
          "outcome.yaml",
        ),
        cwd: root,
        meta: { iteration: 1, slug: "a", round: 1 },
        library: runtime.prompts,
      });
      const file = artifactContextFile(
        session.folderPath,
        "review",
        "dep_findings",
      );
      session.render(`dependency findings: \`${file}\`\n`, {
        dep_findings: `see ${path.join(runtime.paths.recordsRoot, "prior")}`,
      });
      expect(fs.readFileSync(file, "utf8")).toBe(
        `see ${path.join("<records root withheld>", "prior")}`,
      );
    } finally {
      await cleanup(root);
    }
  });
});

describe("launch folder acceptance facts", () => {
  it("redacts the records root from a non-granted turn's acceptance facts", async () => {
    const root = makeTmp("factory-launch-redact-facts-");
    try {
      const runtime = runtimeFor(new FakeHarness({ id: "fake" }), root);
      runtime.paths.recordsRoot = path.join(root, ".records");
      runtime.paths.recordsDir = path.join(runtime.paths.recordsRoot, "goal");
      await runtime.store.ensureLayout();
      const cited = path.join(
        runtime.paths.recordsDir,
        "00001",
        "outcome.yaml",
      );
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
      const session = new LaunchFolderSession({
        runtime,
        facts,
        identity: launchIdentityFor(runtime, { step: "planreturn" }),
        step: "planreturn",
        promptName: "planreturn",
        outcomePath: path.join(
          runtime.paths.recordsDir,
          "00002",
          "outcome.yaml",
        ),
        cwd: runtime.paths.goalCheckout,
        meta: { iteration: 1, round: 1 },
        library: runtime.prompts,
      });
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
        `see ${path.join("<records root withheld>", "goal", "00001", "outcome.yaml")}\n.records/goal/00001/outcome.yaml`,
      );
    } finally {
      await cleanup(root);
    }
  });
});
