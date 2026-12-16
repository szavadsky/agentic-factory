import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { fakeTurnResult } from "../../src/harness/fake/index.js";
import type { SessionRef } from "../../src/harness/types.js";
import {
  applyTurnMap,
  TURN_MAP_MAX_PROMPT_BYTES,
} from "../../src/kernel/agent/turn-map.js";
import { runAgentTurn } from "../../src/kernel/agent.js";
import { resolveTurn } from "../../src/kernel/flow-context.js";
import { loadPromptLibrary } from "../../src/kernel/prompts.js";
import { makeTmp } from "../helpers/tmp.js";
import { setupAgentRuntime } from "./agent-runtime-fixtures.js";
import {
  cleanup,
  implementerVars,
  large,
  mapPathOf,
} from "./turn-map-helpers.js";

function bytes(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

function mapTextOf(result: { mapPath?: string }): string {
  if (!result.mapPath) {
    throw new Error("expected a published turn map");
  }
  return fs.readFileSync(result.mapPath, "utf8");
}

describe("pointer envelope", () => {
  it("envelopes a large static role, keeping entry points inline", async () => {
    const dir = makeTmp("factory-envelope-");
    try {
      const outcomePath = path.join(dir, "outcome.yaml");
      const prompt = Array.from(
        { length: 60 },
        (_, i) => `STATICROLE ${i} ${"x".repeat(40)}`,
      ).join("\n");
      const result = applyTurnMap(
        prompt,
        { task_path: "/g/tasks/a.md" },
        { outcomePath, cwd: dir, step: "implement", promptName: "implementer" },
      );
      expect(bytes(result.prompt)).toBeLessThanOrEqual(
        TURN_MAP_MAX_PROMPT_BYTES,
      );
      expect(result.prompt).toContain(mapPathOf(result.prompt));
      expect(result.prompt).toContain("§instruction");
      expect(result.prompt).toContain(outcomePath);
      expect(result.prompt).toContain("`/g/tasks/a.md`");
      expect(result.prompt).not.toContain("STATICROLE 59");
      const map = mapTextOf(result);
      expect(map).toContain("## instruction");
      expect(map).toContain(prompt);
      expect(result.mapBytes).toBe(bytes(map));
    } finally {
      await cleanup(dir);
    }
  });

  it("envelopes repeated small findings and transformed inputs", async () => {
    const dir = makeTmp("factory-envelope-");
    try {
      const repeated = Array.from(
        { length: 120 },
        () => "- small finding MARKER",
      ).join("\n");
      const first = applyTurnMap(
        `HEAD\n${repeated}`,
        { findings: "- small finding MARKER" },
        {
          outcomePath: path.join(dir, "a.yaml"),
          cwd: dir,
          step: "implement",
          promptName: "implementer",
          validateCmd: "factory validate",
        },
      );
      expect(bytes(first.prompt)).toBeLessThanOrEqual(
        TURN_MAP_MAX_PROMPT_BYTES,
      );
      expect(first.prompt).not.toContain("small finding");
      expect(first.prompt).toContain("Validate before ending the turn");
      expect(first.prompt).toContain("factory validate");
      expect(mapTextOf(first)).toContain(repeated);

      const evidence = large("TRANSFORMED");
      const transformedPrompt = `HEAD\n${evidence.toUpperCase()}`;
      const second = applyTurnMap(
        transformedPrompt,
        { evidence },
        {
          outcomePath: path.join(dir, "b.yaml"),
          cwd: dir,
          step: "implement",
          promptName: "implementer",
        },
      );
      expect(bytes(second.prompt)).toBeLessThanOrEqual(
        TURN_MAP_MAX_PROMPT_BYTES,
      );
      expect(second.prompt).not.toContain("TRANSFORMED LINE 39");
      const map = mapTextOf(second);
      expect(map).toContain("## instruction");
      expect(map).toContain(transformedPrompt);
    } finally {
      await cleanup(dir);
    }
  });

  it("leaves a short ask unchanged and a fitting extraction inline", async () => {
    const dir = makeTmp("factory-envelope-");
    try {
      const facts = {
        outcomePath: path.join(dir, "outcome.yaml"),
        cwd: dir,
        step: "implement",
        promptName: "implementer",
      };
      const short = applyTurnMap("short instruction", {}, facts);
      expect(short.prompt).toBe("short instruction");
      expect(short.mapPath).toBeUndefined();

      const evidence = large("FITS");
      const fitted = applyTurnMap(
        `Do it\n${evidence}\nend`,
        { evidence },
        facts,
      );
      expect(bytes(fitted.prompt)).toBeLessThanOrEqual(
        TURN_MAP_MAX_PROMPT_BYTES,
      );
      expect(fitted.prompt).toContain("§evidence");
      expect(fitted.prompt).not.toContain("FITS line");
      const map = mapTextOf(fitted);
      expect(map).toContain(evidence);
      expect(map).not.toContain("## instruction");
    } finally {
      await cleanup(dir);
    }
  });

  it("sends a pointer-scale initial ask for the real implementer role", async () => {
    const { root, fake, runtime } =
      await setupAgentRuntime("factory-envelope-");
    try {
      let sent = "";
      let sentOutcomePath = "";
      let mapText = "";
      fake.script((req, ctx) => {
        sent = req.prompt;
        sentOutcomePath = req.outcomePath ?? "";
        mapText = fs.readFileSync(mapPathOf(req.prompt), "utf8");
        ctx.writeOutcome({ status: "done", summary: "implemented" });
        return fakeTurnResult(req);
      });
      const result = await runAgentTurn(runtime, {
        target: resolveTurn(runtime, "implementer", "implementer"),
        cwd: root,
        meta: { iteration: 1, slug: "a", step: "implement", round: 1 },
        vars: implementerVars,
        expectation: "any",
      });
      expect(bytes(sent)).toBeLessThanOrEqual(TURN_MAP_MAX_PROMPT_BYTES);
      expect(sent).toContain("§instruction");
      expect(sent).toContain("`/g/tasks/a.md`");
      expect(sent).toContain(sentOutcomePath);
      expect(mapText).toContain("## instruction");
      expect(mapText).toContain("You implement one task");
      expect(result.record.promptBytes).toBe(bytes(sent));
      expect(result.record.packBytes).toBe(bytes(mapText));
    } finally {
      await cleanup(root);
    }
  });

  it("sends a pointer-scale resumed ask", async () => {
    const { root, fake, runtime } =
      await setupAgentRuntime("factory-envelope-");
    try {
      const session: SessionRef = {
        harness: "fake",
        id: "s-1",
        cwd: root,
        model: { id: "fake-implementer" },
        lastRequestStartedAt: new Date().toISOString(),
        retentionTier: "short",
        compacted: false,
      };
      let sent = "";
      let mapText = "";
      fake.script((req, ctx) => {
        sent = req.prompt;
        mapText = fs.readFileSync(mapPathOf(req.prompt), "utf8");
        ctx.writeOutcome({ status: "done", summary: "resumed" });
        return fakeTurnResult(req);
      });
      await runAgentTurn(runtime, {
        target: resolveTurn(
          runtime,
          "implementer",
          "implementer",
          undefined,
          session,
        ),
        cwd: root,
        meta: { iteration: 1, slug: "a", step: "implement", round: 2 },
        vars: implementerVars,
        expectation: "any",
        session,
      });
      expect(bytes(sent)).toBeLessThanOrEqual(TURN_MAP_MAX_PROMPT_BYTES);
      expect(sent).toContain("`/g/tasks/a.md`");
      expect(mapText).toContain("continuing this session");
    } finally {
      await cleanup(root);
    }
  });

  it("sends a pointer-scale repair ask with repeated small findings", async () => {
    const { root, fake, runtime } =
      await setupAgentRuntime("factory-envelope-");
    try {
      const bigStatic = Array.from(
        { length: 50 },
        (_, i) => `REPAIRSTATIC ${i} ${"y".repeat(40)}`,
      ).join("\n");
      const overlay = loadPromptLibrary({
        builtinDir: makeTmp("factory-envelope-prompts-"),
        overrides: {
          "top/messages/delivery-repair":
            `${bigStatic}\n{{findings}}\n{{outcome_schema}}\n` +
            "Write the corrected outcome to {{outcome_path}}",
        },
        defaults: { ...runtime.prompts.defaults },
      });
      let repair = "";
      let repairMap = "";
      fake.script((req, ctx) => {
        // The initial ask already rendered; the repair renders through the
        // overlaid library with a large static role.
        runtime.prompts = overlay;
        ctx.writeOutcome({ status: "done", summary: "first" });
        return fakeTurnResult(req);
      });
      fake.script((req, ctx) => {
        repair = req.prompt;
        repairMap = fs.readFileSync(mapPathOf(req.prompt), "utf8");
        ctx.writeOutcome({ status: "done", summary: "repaired" });
        return fakeTurnResult(req);
      });
      const findings = Array.from(
        { length: 60 },
        (_, i) => `small repair finding ${i} MARKER`,
      );
      let validations = 0;
      const result = await runAgentTurn(runtime, {
        target: resolveTurn(runtime, "implementer", "implementer"),
        cwd: root,
        meta: { iteration: 1, slug: "a", step: "implement", round: 1 },
        vars: implementerVars,
        expectation: "any",
        validate: () => (++validations === 1 ? findings : []),
      });
      expect(fake.calls).toHaveLength(2);
      expect(bytes(repair)).toBeLessThanOrEqual(TURN_MAP_MAX_PROMPT_BYTES);
      expect(repair).not.toContain("REPAIRSTATIC 49");
      expect(repair).not.toContain("small repair finding");
      expect(repairMap).toContain("## instruction");
      expect(repairMap).toContain(bigStatic);
      expect(repairMap).toContain("small repair finding 59 MARKER");
      expect(result.outcome?.summary).toBe("repaired");
    } finally {
      await cleanup(root);
    }
  });
});
