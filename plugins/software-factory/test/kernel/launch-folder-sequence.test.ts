import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { runAgentTurn } from "../../src/kernel/agent.js";
import {
  LaunchFolderSession,
  launchIdentityFor,
} from "../../src/kernel/agent/launch-folder.js";
import { resolveTurn } from "../../src/kernel/flow-context.js";
import type { ArchitectureFlow } from "../../src/kernel/types.js";
import { makeTmp } from "../helpers/tmp.js";
import { runtimeFor } from "./agent-runtime-fixtures.js";
import {
  cleanup,
  folderOf,
  implementerVars,
  large,
} from "./launch-folder-helpers.js";

describe("architect session launch folder sequence", () => {
  it("uses one folder for architect, codereview and plan-return steps", async () => {
    const root = makeTmp("factory-launch-sequence-");
    try {
      const fake = new FakeHarness({ id: "fake" });
      const runtime = runtimeFor(fake, root);
      await runtime.store.ensureLayout();
      const flows: ArchitectureFlow[] = [
        {
          when: ["concerns"],
          steps: [
            { id: "architect" },
            {
              id: "codereview",
              prompt: "codereview",
              alias: "architect",
              session: "architect",
            },
            { id: "pm" },
          ],
        },
      ];
      runtime.configs = {
        ...runtime.configs,
        process: {
          ...runtime.configs.process,
          architecture: { ...runtime.configs.process.architecture, flows },
        },
      };
      const folders: string[] = [];
      for (const step of ["architect", "codereview", "planreturn"]) {
        fake.script((req, ctx) => {
          folders.push(folderOf(req.prompt));
          ctx.writeOutcome({ status: "done", summary: step });
          return fakeTurnResult(req);
        });
        const result = await runAgentTurn(runtime, {
          target: resolveTurn(runtime, "implementer", "implementer"),
          cwd: root,
          meta: { iteration: 1, step, round: 1, architect: "main" },
          vars: { ...implementerVars, findings: large("ARCHFIND") },
          expectation: "any",
          repairTurns: 0,
        });
        expect(result.outcome?.status).toBe("done");
      }
      expect(folders).toHaveLength(3);
      expect(new Set(folders).size).toBe(1);
      const folder = folders[0]!;
      for (const step of ["architect", "codereview", "planreturn"]) {
        expect(
          fs.existsSync(path.join(folder, "steps", step, "validate.ts")),
        ).toBe(true);
      }
      expect(
        fs.existsSync(
          path.join(folder, "steps", "architect", "context", "findings.md"),
        ),
      ).toBe(true);
      expect(fs.existsSync(folder)).toBe(true);
      const records = path.join(root, "goal", "records");
      const files: string[] = [];
      const walk = (dir: string): void => {
        if (!fs.existsSync(dir)) return;
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) walk(full);
          else files.push(entry.name);
        }
      };
      walk(records);
      expect(files.some((name) => name.startsWith("context-map-"))).toBe(false);
    } finally {
      await cleanup(root);
    }
  });
});

describe("launch folder lost between launches", () => {
  it("re-prepares the same folder path from current state", async () => {
    const root = makeTmp("factory-launch-lost-");
    try {
      const runtime = runtimeFor(new FakeHarness({ id: "fake" }), root);
      const identity = launchIdentityFor(runtime, {
        step: "implement",
        slug: "a",
        architect: "main",
      });
      const outcomePath = path.join(
        runtime.paths.recordsDir,
        "00001-i1-a-implement-r1",
        "outcome.yaml",
      );
      const session = (head: string) =>
        new LaunchFolderSession({
          runtime,
          identity,
          step: "implement",
          promptName: "implementer",
          outcomePath,
          cwd: runtime.paths.goalCheckout,
          meta: { iteration: 1, slug: "a", round: 1, base: "base-1" },
          head,
          library: runtime.prompts,
        });
      const oldFindings = large("OLD");
      const first = session("head-1");
      first.render(oldFindings, { findings: oldFindings });
      fs.rmSync(first.folderPath, { recursive: true, force: true });

      const findings = large("CURRENT");
      const second = session("head-2");
      const instruction = second.render(findings, { findings });
      expect(instruction).toContain(second.folderPath);
      expect(second.folderPath).toBe(first.folderPath);
      expect(
        fs.readFileSync(
          path.join(second.stepDir, "context", "findings.md"),
          "utf8",
        ),
      ).toBe(findings);
      expect(fs.existsSync(path.join(second.stepDir, "validate.ts"))).toBe(
        true,
      );
      const manifest = parseYaml(
        fs.readFileSync(second.manifestPath, "utf8"),
      ) as Record<string, any>;
      expect(manifest.commits).toEqual({ base: "base-1", head: "head-2" });
      expect(manifest.files).toEqual({
        "context/findings.md": {
          path: "steps/implement/context/findings.md",
          bytes: Buffer.byteLength(findings, "utf8"),
        },
      });
    } finally {
      await cleanup(root);
    }
  });
});
