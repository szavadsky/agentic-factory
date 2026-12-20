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
import {
  loadPromptLibrary,
  shellQuote,
  type PromptLibrary,
} from "../../src/kernel/prompts.js";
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

interface SectionRange {
  name: string;
  start: number;
  end: number;
  bytes: number;
}

function sectionIndex(map: string): SectionRange[] {
  const lines = map.split("\n");
  const header = lines.findIndex((line) => line === "## Sections");
  if (header === -1) {
    return [];
  }
  let i = header + 1;
  while (i < lines.length && lines[i]!.trim() === "") {
    i++;
  }
  const ranges: SectionRange[] = [];
  while (i < lines.length && lines[i]!.trim() !== "") {
    const match =
      /^- §(.+) — lines (\d+)-(\d+) \(1-based inclusive\), (\d+) bytes$/.exec(
        lines[i]!,
      );
    if (!match) {
      break;
    }
    ranges.push({
      name: match[1]!,
      start: Number(match[2]!),
      end: Number(match[3]!),
      bytes: Number(match[4]!),
    });
    i++;
  }
  return ranges;
}

function rangeText(map: string, range: SectionRange): string {
  return map
    .split("\n")
    .slice(range.start - 1, range.end)
    .join("\n");
}

describe("pointer instruction", () => {
  it("gives a small ask a readable map and a bounded overlayable instruction", () => {
    const dir = makeTmp("factory-envelope-");
    try {
      const outcomePath = path.join(dir, "outcome.yaml");
      const facts = {
        outcomePath,
        cwd: dir,
        step: "implement",
        promptName: "implementer",
        validateCmd: "factory validate",
      };
      const result = applyTurnMap(
        "short instruction",
        { task_path: "/g/tasks/a.md" },
        facts,
      );
      expect(bytes(result.prompt)).toBeLessThanOrEqual(
        TURN_MAP_MAX_PROMPT_BYTES,
      );
      expect(result.mapPath).toBeDefined();
      expect(result.prompt).toContain(mapPathOf(result.prompt));
      expect(result.prompt).toContain("§instruction");
      expect(result.prompt).toContain(outcomePath);
      expect(result.prompt).toContain("factory validate");
      expect(result.prompt).toContain(shellQuote(outcomePath));
      expect(result.prompt).toContain("`/g/tasks/a.md`");
      expect(result.prompt).not.toContain("short instruction");
      const map = mapTextOf(result);
      expect(map).toContain("## instruction");
      expect(map).toContain("short instruction");
      expect(map).toContain("`/g/tasks/a.md`");
      expect(map).toContain("factory validate");
      expect(result.mapBytes).toBe(bytes(map));
      expect(fs.existsSync(result.mapPath!)).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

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

  it("keeps prepared material off the wire even below the extraction threshold", () => {
    const dir = makeTmp("factory-envelope-");
    try {
      const facts = {
        outcomePath: path.join(dir, "outcome.yaml"),
        cwd: dir,
        step: "implement",
        promptName: "implementer",
      };
      const findings = "- small finding MARKER";
      const concerns = "- small concern MARKER";
      const diff = "small diff MARKER";
      const example = "OUTCOME EXAMPLE MARKER";
      const prompt = ["ROLE", findings, concerns, diff, example].join("\n");
      const result = applyTurnMap(
        prompt,
        {
          findings,
          concerns,
          plan_diff: diff,
          outcome_schema: example,
        },
        facts,
      );
      expect(bytes(result.prompt)).toBeLessThanOrEqual(
        TURN_MAP_MAX_PROMPT_BYTES,
      );
      for (const value of [findings, concerns, diff, example]) {
        expect(result.prompt).not.toContain(value);
      }
      const map = mapTextOf(result);
      expect(map).toContain("## findings");
      expect(map).toContain("## concerns");
      expect(map).toContain("## plan_diff");
      expect(map).toContain("## outcome_schema");
      for (const value of [findings, concerns, diff, example]) {
        expect(map).toContain(value);
      }
      expect(map).toContain("§findings");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("envelopes repeated small findings and transformed inputs", () => {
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
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("selects initial, resumed and repair templates with controlled inputs", async () => {
    const { root, fake, runtime } =
      await setupAgentRuntime("factory-envelope-");
    const builtinDir = makeTmp("factory-envelope-prompts-");
    const promptDir = makeTmp("factory-envelope-prompt-overrides-");
    try {
      const taskPath = "/g/tasks/controlled.md";
      const session: SessionRef = {
        harness: "fake",
        id: "s-1",
        cwd: root,
        model: { id: "fake-implementer" },
        lastRequestStartedAt: new Date().toISOString(),
        retentionTier: "short",
        compacted: false,
      };
      const run = async (
        round: number,
        opts: {
          session?: SessionRef;
          validate?: () => string[];
        } = {},
      ) => {
        const mapTexts: string[] = [];
        const prompts: string[] = [];
        if (opts.validate) {
          fake.script((req, ctx) => {
            prompts.push(req.prompt);
            mapTexts.push(fs.readFileSync(mapPathOf(req.prompt), "utf8"));
            ctx.writeOutcome({ status: "done", summary: "first" });
            return fakeTurnResult(req);
          });
          fake.script((req, ctx) => {
            prompts.push(req.prompt);
            mapTexts.push(fs.readFileSync(mapPathOf(req.prompt), "utf8"));
            ctx.writeOutcome({ status: "done", summary: "repaired" });
            return fakeTurnResult(req);
          });
        } else {
          fake.script((req, ctx) => {
            prompts.push(req.prompt);
            mapTexts.push(fs.readFileSync(mapPathOf(req.prompt), "utf8"));
            ctx.writeOutcome({ status: "done", summary: "done" });
            return fakeTurnResult(req);
          });
        }
        const result = await runAgentTurn(runtime, {
          target: resolveTurn(
            runtime,
            "implementer",
            "implementer",
            undefined,
            opts.session,
          ),
          cwd: root,
          meta: { iteration: 1, slug: "a", step: "implement", round },
          vars: {
            ...implementerVars,
            task_path: taskPath,
            findings: opts.validate ? "PREVIOUS-FINDINGS" : "",
          },
          expectation: "any",
          ...(opts.session ? { session: opts.session } : {}),
          ...(opts.validate ? { validate: opts.validate } : {}),
        });
        return { mapTexts, prompts, result };
      };
      const writePrompt = (relativePath: string, content: string) => {
        const filePath = path.join(promptDir, relativePath);
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        fs.writeFileSync(filePath, content);
      };
      writePrompt(
        "top/initial/implementer.md",
        "INITIAL-ROLE-MARKER {{task_path}} {{findings}}",
      );
      writePrompt(
        "top/resumed/implementer.md",
        "RESUMED-ROLE-MARKER {{task_path}} {{findings}}",
      );
      writePrompt(
        "top/messages/delivery-repair.md",
        "REPAIR-ROLE-MARKER {{findings}} {{outcome_schema}}",
      );
      writePrompt(
        "top/messages/turn-map-instruction.md",
        "Context map prepared for you: `{{context_map_path}}` — " +
          "CONTROLLED-INSTRUCTION-MARKER\n§{{context_map_instruction_section}}" +
          "\n- task file: `{{task_path}}`\n- worktree: `{{context_map_cwd}}`" +
          "\n- outcome: `{{outcome_path}}`\n{{validate_invocation}}",
      );
      writePrompt(
        "top/messages/turn-map.md",
        "CONTROLLED-MAP-MARKER\n" +
          "- recovered task: `{{task_path}}`\n" +
          "- recovered worktree: `{{context_map_cwd}}`\n" +
          "{{context_map_sections}}",
      );
      const controlled = loadPromptLibrary({
        builtinDir,
        overrideDirs: [promptDir],
        defaults: { ...runtime.prompts.defaults },
      });
      runtime.prompts = controlled;

      const initial = await run(1);
      expect(initial.mapTexts).toHaveLength(1);
      expect(initial.prompts[0]).toContain("CONTROLLED-INSTRUCTION-MARKER");
      expect(initial.prompts[0]).toContain(`- task file: \`${taskPath}\``);
      expect(initial.prompts[0]).toContain(`- worktree: \`${root}\``);
      expect(initial.mapTexts[0]).toContain("CONTROLLED-MAP-MARKER");
      expect(initial.mapTexts[0]).toContain("INITIAL-ROLE-MARKER");
      expect(initial.mapTexts[0]).not.toContain("RESUMED-ROLE-MARKER");
      expect(initial.mapTexts[0]).toContain(
        `- recovered task: \`${taskPath}\``,
      );
      expect(initial.mapTexts[0]).toContain(
        `- recovered worktree: \`${root}\``,
      );

      const resumed = await run(2, { session });
      expect(resumed.mapTexts).toHaveLength(1);
      expect(resumed.mapTexts[0]).toContain("RESUMED-ROLE-MARKER");
      expect(resumed.mapTexts[0]).not.toContain("INITIAL-ROLE-MARKER");
      expect(resumed.prompts[0]).toContain("CONTROLLED-INSTRUCTION-MARKER");
      expect(resumed.prompts[0]).toContain(`\`${taskPath}\``);
      expect(resumed.mapTexts[0]).toContain(
        `- recovered task: \`${taskPath}\``,
      );
      expect(resumed.mapTexts[0]).toContain(
        `- recovered worktree: \`${root}\``,
      );

      let validations = 0;
      const repaired = await run(1, {
        validate: () => (++validations === 1 ? ["REPAIR-FINDING-X"] : []),
      });
      expect(repaired.prompts).toHaveLength(2);
      expect(repaired.mapTexts).toHaveLength(2);
      expect(repaired.mapTexts[1]).toContain("REPAIR-ROLE-MARKER");
      expect(repaired.mapTexts[1]).toContain("REPAIR-FINDING-X");
      expect(repaired.mapTexts[1]).not.toContain("INITIAL-ROLE-MARKER");
      expect(repaired.prompts[1]).toContain("CONTROLLED-INSTRUCTION-MARKER");
      expect(repaired.prompts[1]).not.toContain("REPAIR-FINDING-X");
      // The repair path recovers the assignment from the controlled map
      // entry points, not the shipped template's labels.
      expect(repaired.mapTexts[1]).toContain(
        `- recovered task: \`${taskPath}\``,
      );
      expect(repaired.mapTexts[1]).toContain(
        `- recovered worktree: \`${root}\``,
      );
      expect(repaired.prompts[1]).toContain(`- task file: \`${taskPath}\``);
      expect(repaired.prompts[1]).toContain(`- worktree: \`${root}\``);
      expect(repaired.result.outcome?.summary).toBe("repaired");
    } finally {
      await cleanup(root);
      fs.rmSync(builtinDir, { recursive: true, force: true });
      fs.rmSync(promptDir, { recursive: true, force: true });
    }
  });
});

describe("pointer instruction sections index", () => {
  it("fails loudly when no sections block verifies", () => {
    const dir = makeTmp("factory-envelope-");
    try {
      const outcomeDir = path.join(dir, "outcome");
      fs.mkdirSync(outcomeDir);
      const findings = "alpha\nbeta";
      const prompt = "ask above\n" + findings;
      const library: PromptLibrary = {
        defaults: {},
        placeholders: () => [],
        child: () => library,
        render: (fragment, vars = {}) =>
          fragment === "turn-map"
            ? `## Sections\n\n- §instruction — lines 1-2 (1-based inclusive), 3 bytes\n\n${String(vars.findings)}`
            : `\`Context map prepared for you: ${String(vars.context_map_path)}\` §${String(vars.context_map_instruction_section)}`,
      };
      expect(() =>
        applyTurnMap(
          prompt,
          { findings },
          {
            outcomePath: path.join(outcomeDir, "outcome.yaml"),
            cwd: dir,
            step: "implement",
            promptName: "implementer",
          },
          undefined,
          library,
        ),
      ).toThrow(/sections block unverifiable/);
      expect(fs.readdirSync(outcomeDir)).toEqual([]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("pointer instruction runtime", () => {
  it("reuses an identical map within a turn and isolates a distinct ask", () => {
    const dir = makeTmp("factory-envelope-");
    try {
      const facts = {
        outcomePath: path.join(dir, "outcome.yaml"),
        cwd: dir,
        step: "implement",
        promptName: "implementer",
        validateCmd: "factory validate",
      };
      const prompt = "short instruction";
      const values = { task_path: "/g/tasks/a.md" };
      const first = applyTurnMap(prompt, values, facts);
      const second = applyTurnMap(prompt, values, facts);
      expect(first.mapPath).toBeDefined();
      expect(second.mapPath).toBe(first.mapPath);

      const distinct = applyTurnMap(
        "different short instruction",
        values,
        facts,
      );
      expect(distinct.mapPath).toBeDefined();
      expect(distinct.mapPath).not.toBe(first.mapPath);

      // Every ask is mapped, however close to the bound it already is.
      const nearCap = "x".repeat(TURN_MAP_MAX_PROMPT_BYTES - 1);
      const nearCapResult = applyTurnMap(nearCap, {}, facts);
      expect(nearCapResult.mapPath).toBeDefined();
      expect(bytes(nearCapResult.prompt)).toBeLessThanOrEqual(
        TURN_MAP_MAX_PROMPT_BYTES,
      );
      expect(nearCapResult.prompt).not.toBe(nearCap);
      expect(mapTextOf(nearCapResult)).toContain(nearCap);

      const evidence = large("FITS");
      const fitted = applyTurnMap(
        `Do it\n${evidence}\nend`,
        { evidence },
        facts,
      );
      expect(bytes(fitted.prompt)).toBeLessThanOrEqual(
        TURN_MAP_MAX_PROMPT_BYTES,
      );
      expect(fitted.prompt).toContain("§instruction");
      expect(fitted.prompt).toContain("Sections index");
      expect(fitted.prompt).not.toContain("FITS line");
      expect(fitted.prompt).not.toContain("Do it");
      const map = mapTextOf(fitted);
      expect(map).toContain(evidence);
      expect(map).toContain("## instruction");
      const fittedRanges = sectionIndex(map);
      expect(fittedRanges.map((range) => range.name)).toEqual([
        "instruction",
        "evidence",
      ]);
      const evidenceRange = fittedRanges.find(
        (range) => range.name === "evidence",
      )!;
      expect(rangeText(map, evidenceRange)).toBe(evidence);
      expect(evidenceRange.bytes).toBe(bytes(evidence));
      const fittedInstruction = fittedRanges.find(
        (range) => range.name === "instruction",
      )!;
      expect(rangeText(map, fittedInstruction)).toBe("Do it\n§evidence\nend");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("indexes every section exactly when a value before the block contains a Sections heading", () => {
    const dir = makeTmp("factory-envelope-");
    try {
      const findings = "alpha\n## Sections\nbeta";
      const prompt = "ask above\n" + findings;
      const library: PromptLibrary = {
        defaults: {},
        placeholders: () => [],
        child: () => library,
        render: (fragment, vars = {}) =>
          fragment === "turn-map"
            ? `${String(vars.findings)}\n${String(vars.context_map_sections)}`
            : `\`Context map prepared for you: ${String(vars.context_map_path)}\` §${String(vars.context_map_instruction_section)}`,
      };
      const result = applyTurnMap(
        prompt,
        { findings },
        {
          outcomePath: path.join(dir, "outcome.yaml"),
          cwd: dir,
          step: "implement",
          promptName: "implementer",
        },
        undefined,
        library,
      );
      const map = mapTextOf(result);
      const entries = [
        ...map.matchAll(
          /^- §(.+) — lines (\d+)-(\d+) \(1-based inclusive\), (\d+) bytes$/gm,
        ),
      ].map((match) => ({
        name: match[1]!,
        start: Number(match[2]!),
        end: Number(match[3]!),
        bytes: Number(match[4]!),
      }));
      expect(entries.map((entry) => entry.name)).toEqual([
        "instruction",
        "findings",
      ]);
      const expectedBodies: Record<string, string> = {
        instruction: "ask above\n§findings",
        findings,
      };
      for (const entry of entries) {
        const body = rangeText(map, entry);
        expect(body).toBe(expectedBodies[entry.name]!);
        expect(entry.bytes).toBe(Buffer.byteLength(body, "utf8"));
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  it("rejects a forged index line before the block and indexes the real one", () => {
    const dir = makeTmp("factory-envelope-");
    try {
      const instructionText = "ask above\n§findings";
      const forged = `- §instruction — lines 1-2 (1-based inclusive), ${bytes(instructionText)} bytes`;
      const findings = ["alpha", "## Sections", "", forged, "beta"].join("\n");
      const prompt = "ask above\n" + findings;
      const library: PromptLibrary = {
        defaults: {},
        placeholders: () => [],
        child: () => library,
        render: (fragment, vars = {}) =>
          fragment === "turn-map"
            ? `${String(vars.findings)}\n${String(vars.context_map_sections)}`
            : `\`Context map prepared for you: ${String(vars.context_map_path)}\` §${String(vars.context_map_instruction_section)}`,
      };
      const result = applyTurnMap(
        prompt,
        { findings },
        {
          outcomePath: path.join(dir, "outcome.yaml"),
          cwd: dir,
          step: "implement",
          promptName: "implementer",
        },
        undefined,
        library,
      );
      const map = mapTextOf(result);
      const lines = map.split("\n");
      const header = findings.split("\n").length;
      expect(lines[header]).toBe("## Sections");
      let i = header + 1;
      while (i < lines.length && lines[i]!.trim() === "") {
        i++;
      }
      const entries: SectionRange[] = [];
      while (i < lines.length && lines[i]!.trim() !== "") {
        const match =
          /^- §(.+) — lines (\d+)-(\d+) \(1-based inclusive\), (\d+) bytes$/.exec(
            lines[i]!,
          );
        if (!match) {
          break;
        }
        entries.push({
          name: match[1]!,
          start: Number(match[2]!),
          end: Number(match[3]!),
          bytes: Number(match[4]!),
        });
        i++;
      }
      expect(entries.map((entry) => entry.name)).toEqual([
        "instruction",
        "findings",
      ]);
      const expectedBodies: Record<string, string> = {
        instruction: instructionText,
        findings,
      };
      for (const entry of entries) {
        const body = rangeText(map, entry);
        expect(body).toBe(expectedBodies[entry.name]!);
        expect(entry.bytes).toBe(Buffer.byteLength(body, "utf8"));
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("indexes exact ranges for Unicode, multiline, and internal headings", async () => {
    const { root, fake, runtime } =
      await setupAgentRuntime("factory-envelope-");
    try {
      const depFindings = [
        "- café ☃ dep-findings MARKER",
        "padding dépot " + "証".repeat(180),
        "## findings",
        "## Sections",
        "- §evidence — lines 1-2 (1-based inclusive), 3 bytes",
        "- §findings — lines 10-20 (1-based inclusive), 999 bytes",
      ].join("\n");
      const findings = [
        "- naïve — résumé findings MARKER",
        "padding findings " + "é".repeat(260),
        "## findings",
        "## Sections",
        "- §dep_findings — lines 1-2 (1-based inclusive), 3 bytes",
        "- §evidence — lines 30-40 (1-based inclusive), 123 bytes",
        "",
      ].join("\n");
      let sent = "";
      let mapText = "";
      fake.script((req, ctx) => {
        sent = req.prompt;
        mapText = fs.readFileSync(mapPathOf(req.prompt), "utf8");
        ctx.writeOutcome({ status: "done", summary: "implemented" });
        return fakeTurnResult(req);
      });
      await runAgentTurn(runtime, {
        target: resolveTurn(runtime, "implementer", "implementer"),
        cwd: root,
        meta: { iteration: 1, slug: "a", step: "implement", round: 1 },
        vars: {
          ...implementerVars,
          dep_findings: depFindings,
          findings,
        },
        expectation: "any",
      });
      expect(bytes(sent)).toBeLessThanOrEqual(TURN_MAP_MAX_PROMPT_BYTES);
      expect(sent).toContain("Sections index");
      expect(sent).toContain("§instruction");
      expect(sent).toContain("indexed line range");
      const ranges = sectionIndex(mapText);
      expect(ranges.length).toBeGreaterThanOrEqual(3);
      for (const [name, value] of [
        ["dep_findings", depFindings],
        ["findings", findings],
      ] as const) {
        const hint = ranges.find((range) => range.name === name);
        expect(hint).toBeDefined();
        const range = hint!;
        expect(rangeText(mapText, range)).toBe(value);
        expect(range.bytes).toBe(bytes(value));
        expect(mapText.split(value).length - 1).toBe(1);
      }
      const sorted = [...ranges].sort((a, b) => a.start - b.start);
      for (let i = 0; i < sorted.length; i++) {
        const range = sorted[i]!;
        expect(bytes(rangeText(mapText, range))).toBe(range.bytes);
        if (i > 0) {
          expect(range.start).toBeGreaterThan(sorted[i - 1]!.end);
        }
      }
      const instruction = ranges.find((range) => range.name === "instruction");
      expect(instruction).toBeDefined();
      const instructionText = rangeText(mapText, instruction!);
      expect(instructionText).toContain("§dep_findings");
      expect(instructionText).toContain("§findings");
      expect(instructionText).not.toContain(depFindings);
      expect(instructionText).not.toContain(findings);
      expect(instructionText).not.toContain("dep-findings MARKER");
      expect(instructionText).not.toContain("findings MARKER");
    } finally {
      await cleanup(root);
    }
  });

  it("keeps a large refusal/instruction context in the indexed envelope", async () => {
    const dir = makeTmp("factory-envelope-");
    try {
      const refusalAsk = [
        "## Unfinished refusal context",
        ...Array.from(
          { length: 60 },
          (_, i) => `refusal context ${i} ${"é".repeat(30)} ${"x".repeat(20)}`,
        ),
        "REFUSAL LAST LINE MARKER",
      ].join("\n");
      expect(bytes(refusalAsk)).toBeGreaterThan(2048);
      const evidence = Array.from(
        { length: 40 },
        (_, i) => `évidence ☃ line ${i} ${"é".repeat(25)}`,
      ).join("\n");
      const prompt = `${refusalAsk}\n\nTRACE\n${evidence}\nEND`;
      const result = applyTurnMap(
        prompt,
        { evidence },
        {
          outcomePath: path.join(dir, "outcome.yaml"),
          cwd: dir,
          step: "implement",
          promptName: "implementer",
        },
      );
      expect(bytes(result.prompt)).toBeLessThanOrEqual(
        TURN_MAP_MAX_PROMPT_BYTES,
      );
      expect(result.prompt).toContain("Sections index");
      expect(result.prompt).toContain("§instruction");
      expect(result.prompt).toContain("indexed line range");
      expect(result.prompt).not.toContain("REFUSAL LAST LINE MARKER");
      const map = mapTextOf(result);
      const ranges = sectionIndex(map);
      const instructionRange = ranges.find(
        (range) => range.name === "instruction",
      );
      expect(instructionRange).toBeDefined();
      const expectedInstruction = `${refusalAsk}\n\nTRACE\n§evidence\nEND`;
      expect(rangeText(map, instructionRange!)).toBe(expectedInstruction);
      expect(instructionRange!.bytes).toBe(bytes(expectedInstruction));
      const evidenceRange = ranges.find((range) => range.name === "evidence");
      expect(evidenceRange).toBeDefined();
      expect(rangeText(map, evidenceRange!)).toBe(evidence);
      expect(evidenceRange!.bytes).toBe(bytes(evidence));
      expect(evidenceRange!.bytes).toBeGreaterThan(evidence.length);
      expect(map.split(evidence).length - 1).toBe(1);
      expect(result.mapBytes).toBe(bytes(map));
    } finally {
      await cleanup(dir);
    }
  });
});

describe("pointer envelope live roles", () => {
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
      expect(mapText).toContain("## instruction");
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
          "top/messages/turn-map-instruction":
            "Context map prepared for you: `{{context_map_path}}` " +
            "§{{context_map_instruction_section}} {{validate_invocation}}",
          "top/messages/turn-map": "{{context_map_sections}}",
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
