import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { runProcess } from "../../src/core/proc.js";
import { FakeHarness } from "../../src/harness/fake/index.js";
import {
  LaunchFolderSession,
  launchIdentityFor,
} from "../../src/kernel/agent/launch-folder.js";
import { deliverableTargetsFor } from "../../src/kernel/agent/launch-folder-validation.js";
import { loadPrompts } from "../../src/kernel/prompts.js";
import { makeTmp } from "../helpers/tmp.js";
import { runtimeFor } from "./agent-runtime-fixtures.js";
import { cleanup, large } from "./launch-folder-helpers.js";
import {
  containsRefOrDefs,
  props,
  type SchemaObj,
} from "./invocation-schema-helpers.js";

describe("launch folder invocation schemas and deliverable validation", () => {
  it("writes front deliverable schemas and checks outcome, class.yaml, and tasks/ when run without args", async () => {
    const root = makeTmp("factory-front-schema-");
    try {
      const runtime = runtimeFor(new FakeHarness({ id: "fake" }), root);
      await runtime.store.ensureLayout();
      const classPath = path.join(runtime.paths.goalDir, "class.yaml");
      const tasksDir = path.join(runtime.paths.goalDir, "tasks");
      const outcomePath = path.join(
        runtime.paths.recordsDir,
        "00001-i1-front-r1",
        "outcome.yaml",
      );
      fs.mkdirSync(path.dirname(outcomePath), { recursive: true });
      fs.mkdirSync(tasksDir, { recursive: true });
      const targets = deliverableTargetsFor("front", "front", {
        class_path: classPath,
        tasks_dir: tasksDir,
      });
      const session = new LaunchFolderSession({
        runtime,
        identity: launchIdentityFor(runtime, { step: "front" }),
        step: "front",
        promptName: "front",
        outcomePath,
        cwd: runtime.paths.goalCheckout,
        meta: { iteration: 1, round: 1 },
        library: runtime.prompts,
        deliverableTargets: targets,
      });
      session.render("front prompt", {});
      for (const name of [
        "outcome.schema.yaml",
        "class.schema.yaml",
        "task.schema.yaml",
      ]) {
        const file = path.join(session.schemasDir, name);
        expect(fs.existsSync(file)).toBe(true);
        const parsed = parseYaml(fs.readFileSync(file, "utf8")) as SchemaObj;
        expect(containsRefOrDefs(parsed)).toBe(false);
        expect(Array.isArray(parsed.examples)).toBe(true);
      }
      fs.writeFileSync(
        session.outcomePath,
        "status: done\nsummary: classified\n",
      );
      fs.writeFileSync(classPath, "class: trivial\nslug: first-task\n");
      fs.writeFileSync(
        path.join(tasksDir, "first-task.md"),
        "---\nslug: first-task\ntitle: First task\ntype: development\ndeps: []\nrevision: 1\n---\n\nTask body.\n",
      );
      const ok = await runProcess({
        cmd: [process.execPath, session.validationScriptPath],
        cwd: root,
      });
      expect(ok.code, ok.stderr + ok.stdout).toBe(0);

      fs.rmSync(classPath);
      const missingClass = await runProcess({
        cmd: [process.execPath, session.validationScriptPath],
        cwd: root,
      });
      expect(missingClass.code).not.toBe(0);
      expect(missingClass.stderr).toContain("missing required deliverable");

      fs.writeFileSync(classPath, "class: trivial\nslug: first-task\n");
      const badArg = path.join(root, "bad-explicit.yaml");
      fs.writeFileSync(badArg, "status: bogus\n");
      const explicit = await runProcess({
        cmd: [process.execPath, session.validationScriptPath, badArg],
        cwd: root,
      });
      expect(explicit.code).not.toBe(0);
      expect(explicit.stderr).toContain("unknown file kind");
    } finally {
      await cleanup(root);
    }
  }, 120_000);

  it("writes pm deliverable schemas and validates outcome, tasks/, and holds/ when run without args", async () => {
    const root = makeTmp("factory-pm-schema-");
    try {
      const runtime = runtimeFor(new FakeHarness({ id: "fake" }), root);
      await runtime.store.ensureLayout();
      const tasksDir = path.join(runtime.paths.goalDir, "tasks");
      const holdsDir = path.join(runtime.paths.goalDir, "holds");
      const outcomePath = path.join(
        runtime.paths.recordsDir,
        "00001-i1-pm-r1",
        "outcome.yaml",
      );
      fs.mkdirSync(path.dirname(outcomePath), { recursive: true });
      fs.mkdirSync(tasksDir, { recursive: true });
      fs.mkdirSync(holdsDir, { recursive: true });
      const targets = deliverableTargetsFor("pm", "pm", {
        tasks_dir: tasksDir,
        holds_dir: holdsDir,
      });
      const session = new LaunchFolderSession({
        runtime,
        identity: launchIdentityFor(runtime, { step: "pm" }),
        step: "pm",
        promptName: "pm",
        outcomePath,
        cwd: runtime.paths.goalCheckout,
        meta: { iteration: 1, round: 1 },
        library: runtime.prompts,
        deliverableTargets: targets,
      });
      session.render("pm prompt", {});
      for (const name of [
        "outcome.schema.yaml",
        "task.schema.yaml",
        "hold.schema.yaml",
      ]) {
        expect(fs.existsSync(path.join(session.schemasDir, name))).toBe(true);
      }
      fs.writeFileSync(session.outcomePath, "status: done\nsummary: drafted\n");
      fs.writeFileSync(
        path.join(tasksDir, "alpha.md"),
        "---\nslug: alpha\ntitle: Alpha task\ntype: development\ndeps: []\nrevision: 1\n---\n\nBody.\n",
      );
      fs.writeFileSync(
        path.join(holdsDir, "h1.yaml"),
        "slugs: [alpha]\ngoal: false\n",
      );
      const ok = await runProcess({
        cmd: [process.execPath, session.validationScriptPath],
        cwd: root,
      });
      expect(ok.code, ok.stderr + ok.stdout).toBe(0);

      fs.writeFileSync(path.join(holdsDir, "h1.yaml"), "slugs: not-an-array\n");
      const badHold = await runProcess({
        cmd: [process.execPath, session.validationScriptPath],
        cwd: root,
      });
      expect(badHold.code).not.toBe(0);
    } finally {
      await cleanup(root);
    }
  }, 120_000);

  it("reflects field-file overlays from a repo prompt layer in emitted schema YAML and restores deleted schemas mid-session", async () => {
    const root = makeTmp("factory-schema-overlay-");
    try {
      const runtime = runtimeFor(new FakeHarness({ id: "fake" }), root);
      await runtime.store.ensureLayout();
      const overlayDir = path.join(root, ".factory", "prompts");
      const fieldFile = path.join(
        overlayDir,
        "include/fields/outcome/summary.md",
      );
      fs.mkdirSync(path.dirname(fieldFile), { recursive: true });
      fs.writeFileSync(fieldFile, "REPO OVERLAY SUMMARY DESCRIPTION\n", "utf8");
      const library = loadPrompts(runtime.configs.process, root, {});
      const session = new LaunchFolderSession({
        runtime,
        identity: launchIdentityFor(runtime, { step: "implement", slug: "a" }),
        step: "implement",
        promptName: "implementer",
        outcomePath: path.join(
          runtime.paths.recordsDir,
          "00001-i1-a-implement-r1",
          "outcome.yaml",
        ),
        cwd: runtime.paths.goalCheckout,
        meta: { iteration: 1, slug: "a", round: 1 },
        library,
      });
      session.render(large("BODY"), { findings: large("BODY") });
      const parsed = parseYaml(
        fs.readFileSync(session.outcomeSchemaPath, "utf8"),
      ) as SchemaObj;
      expect(props(parsed).summary?.description).toContain(
        "REPO OVERLAY SUMMARY DESCRIPTION",
      );

      fs.rmSync(session.schemasDir, { recursive: true, force: true });
      expect(fs.existsSync(session.outcomeSchemaPath)).toBe(false);
      session.render(large("BODY2"), { findings: large("BODY2") });
      expect(fs.existsSync(session.outcomeSchemaPath)).toBe(true);
    } finally {
      await cleanup(root);
    }
  });
});
