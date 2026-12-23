import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { runProcess } from "../../src/core/proc.js";
import { FakeHarness } from "../../src/harness/fake/index.js";
import {
  LaunchFolderSession,
  launchIdentityFor,
} from "../../src/kernel/agent/launch-folder.js";
import { makeTmp } from "../helpers/tmp.js";
import { runtimeFor } from "./agent-runtime-fixtures.js";
import { cleanup, large } from "./launch-folder-helpers.js";

function sessionFor(runtime: ReturnType<typeof runtimeFor>) {
  const identity = launchIdentityFor(runtime, {
    step: "implement",
    slug: "a",
    architect: "main",
  });
  return new LaunchFolderSession({
    runtime,
    identity,
    step: "implement",
    promptName: "implementer",
    outcomePath: path.join(
      runtime.paths.recordsDir,
      "00001-i1-a-implement-r1",
      "outcome.yaml",
    ),
    cwd: runtime.paths.goalCheckout,
    meta: { iteration: 1, slug: "a", round: 1, base: "base-1" },
    head: "head-1",
    library: runtime.prompts,
  });
}

describe("launch folder validate script and mid-session loss", () => {
  it("runs validate.ts and propagates the factory validate exit", async () => {
    const root = makeTmp("factory-launch-validate-");
    try {
      const runtime = runtimeFor(new FakeHarness({ id: "fake" }), root);
      await runtime.store.ensureLayout();
      const session = sessionFor(runtime);
      const findings = large("VALIDATE");
      session.render(findings, { findings });
      const bad = path.join(root, "bad-outcome.yaml");
      fs.writeFileSync(bad, "status: bogus\n", "utf8");
      const result = await runProcess({
        cmd: [process.execPath, session.validationScriptPath, bad],
        cwd: root,
      });
      expect(result.code).not.toBe(0);
      expect(result.stderr).toContain("unknown file kind");
      expect(result.stderr).toContain(bad);
    } finally {
      await cleanup(root);
    }
  }, 60_000);

  it("re-prepares the folder mid-session after the folder or manifest is lost", async () => {
    const root = makeTmp("factory-launch-lost-mid-");
    try {
      const runtime = runtimeFor(new FakeHarness({ id: "fake" }), root);
      await runtime.store.ensureLayout();
      const session = sessionFor(runtime);
      const firstFindings = large("QAONE");
      session.render(firstFindings, { findings: firstFindings });
      fs.rmSync(session.manifestPath, { force: true });
      session.render(firstFindings, { findings: firstFindings });
      expect(fs.existsSync(session.manifestPath)).toBe(true);
      fs.rmSync(session.folderPath, { recursive: true, force: true });
      const secondFindings = large("QATWO");
      session.render(secondFindings, { findings: secondFindings });
      expect(
        fs.readFileSync(
          path.join(session.stepDir, "context", "findings.md"),
          "utf8",
        ),
      ).toBe(secondFindings);
      expect(fs.existsSync(session.validationScriptPath)).toBe(true);
    } finally {
      await cleanup(root);
    }
  });
});
