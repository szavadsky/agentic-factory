import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { runAgentTurn } from "../../src/kernel/agent.js";
import { TURN_MAP_MAX_PROMPT_BYTES } from "../../src/kernel/agent/turn-map.js";
import { resolveTurn } from "../../src/kernel/flow-context.js";
import { resumeNote } from "../../src/kernel/flow-context-sessions.js";
import { loadPromptLibrary } from "../../src/kernel/prompts.js";
import type { KernelRuntime } from "../../src/kernel/types.js";
import { makeTmp } from "../helpers/tmp.js";
import type { TmpRepo } from "../helpers/tmp-repo.js";
import {
  cleanupFlowRepo,
  type FlowRepoOptions,
  makeRuntime,
  setupFlowRepo,
} from "./s2-helpers.js";
import { outcome } from "./test-env.js";
import { cleanup, mapPathOf, promptWithMap } from "./turn-map-helpers.js";

function expectNotedAsk(
  req: { prompt: string },
  note: string,
  markers: readonly string[],
): string {
  const visible = promptWithMap(req);
  expect(note.length).toBeGreaterThan(0);
  expect(visible.split(note)).toHaveLength(2);
  for (const marker of markers) expect(visible).toContain(marker);
  expect(Buffer.byteLength(req.prompt, "utf8")).toBeLessThanOrEqual(
    TURN_MAP_MAX_PROMPT_BYTES,
  );
  return visible;
}

const implementerVars = {
  cleanliness_revision: "false",
  task_path: "/g/tasks/a.md",
  report_path: "",
  front_pack: "",
  worktree: "/wt/a",
  resume_note: "",
  setup_command: "none",
  gate_commands: "none",
  base_gates: "not recorded",
  findings: "",
};

const BASE_ALIASES = {
  architect: { harness: "a", model: "ma-arch" },
  pm: { harness: "a", model: "ma-pm" },
  reviewer: { harness: "b", model: "mb-review" },
  steward: { harness: "a", model: "ma-steward" },
};

type AliasSpec = NonNullable<FlowRepoOptions["aliases"]>[string];

async function tierRuntime(implementer: AliasSpec): Promise<{
  repo: TmpRepo;
  runtime: KernelRuntime;
  a: FakeHarness;
  b: FakeHarness;
}> {
  const { repo, goal } = setupFlowRepo({
    semaphores: [{ name: "overall", max: 2 }],
    limits: { overallSemaphore: "overall" },
    aliases: { ...BASE_ALIASES, implementer },
  });
  const a = new FakeHarness({ id: "a" });
  const b = new FakeHarness({ id: "b" });
  const runtime = await makeRuntime(repo, goal, { a, b });
  return { repo, runtime, a, b };
}

function quota() {
  return { stop: { kind: "infra", cause: "quota" } as const };
}

function spec(
  runtime: KernelRuntime,
  repo: TmpRepo,
  opts: { base?: string; vars?: Record<string, string> } = {},
) {
  return {
    target: resolveTurn(runtime, "implementer", "implementer"),
    cwd: repo.dir,
    meta: {
      iteration: 1,
      slug: "a",
      step: "implement",
      round: 1,
      ...(opts.base ? { base: opts.base } : {}),
    },
    vars: { ...implementerVars, ...opts.vars },
    expectation: "any" as const,
  };
}

function deliverOnB(b: FakeHarness): void {
  b.script((req, ctx) => {
    ctx.writeOutcome(outcome({ summary: "done on b" }));
    return fakeTurnResult(req);
  });
}

function registerFallbackPromptAfterEdits(): void {
  it("sends the assess-first note to a fallback after edits", async () => {
    const t = await tierRuntime({
      harness: "a",
      model: "ma",
      fallbacks: [{ harness: "b", model: "mb" }],
    });
    try {
      t.a.script((req) => {
        fs.writeFileSync(path.join(req.cwd!, "edited.txt"), "edit\n", "utf8");
        return fakeTurnResult(req, quota());
      });
      deliverOnB(t.b);

      await runAgentTurn(t.runtime, spec(t.runtime, t.repo));

      const primaryPrompt = promptWithMap(t.a.calls[0]!);
      // The fallback prompt is the primary prompt behind one resume note; the
      // note's wording is the prompts' to change.
      const fallbackPrompt = expectNotedAsk(
        t.b.calls[0]!,
        resumeNote(t.runtime.prompts, "fallback").trim(),
        [
          "You implement one task",
          "- task: `/g/tasks/a.md`",
          "- worktree: `/wt/a`",
        ],
      );
      expect(fallbackPrompt).not.toBe(primaryPrompt);
    } finally {
      cleanupFlowRepo(t.repo);
    }
  });
}

function registerFallbackPromptWithoutWork(): void {
  it("keeps the plain ask when a fallback follows no work", async () => {
    const t = await tierRuntime({
      harness: "a",
      model: "ma",
      fallbacks: [{ harness: "b", model: "mb" }],
    });
    try {
      t.a.scriptResult(quota());
      deliverOnB(t.b);

      await runAgentTurn(t.runtime, spec(t.runtime, t.repo));

      expect(promptWithMap(t.b.calls[0]!)).toBe(promptWithMap(t.a.calls[0]!));
    } finally {
      cleanupFlowRepo(t.repo);
    }
  });
}

function registerFallbackPromptPastBase(): void {
  it("sends the note when the branch already carries commits past the base", async () => {
    const t = await tierRuntime({
      harness: "a",
      model: "ma",
      fallbacks: [{ harness: "b", model: "mb" }],
    });
    try {
      const base = t.repo.git(["rev-parse", "HEAD"]).stdout.trim();
      t.repo.writeFile("carried.txt", "carried work\n");
      t.repo.commit("carried work");
      t.a.scriptResult(quota());
      deliverOnB(t.b);

      await runAgentTurn(t.runtime, spec(t.runtime, t.repo, { base }));

      const primaryPrompt = promptWithMap(t.a.calls[0]!);
      const fallbackPrompt = expectNotedAsk(
        t.b.calls[0]!,
        resumeNote(t.runtime.prompts, "fallback").trim(),
        [
          "You implement one task",
          "- task: `/g/tasks/a.md`",
          "- worktree: `/wt/a`",
        ],
      );
      expect(fallbackPrompt).not.toBe(primaryPrompt);
    } finally {
      cleanupFlowRepo(t.repo);
    }
  });
}

function registerFallbackPromptRelaunchAlreadyNoted(): void {
  it("does not add a second note when the ask already carries one", async () => {
    const t = await tierRuntime({
      harness: "a",
      model: "ma",
      fallbacks: [{ harness: "b", model: "mb" }],
    });
    try {
      const resume_note = resumeNote(t.runtime.prompts, "relaunch", {
        branch: "task/a",
      });
      t.a.script((req) => {
        fs.writeFileSync(path.join(req.cwd!, "edited.txt"), "edit\n", "utf8");
        return fakeTurnResult(req, quota());
      });
      deliverOnB(t.b);

      await runAgentTurn(
        t.runtime,
        spec(t.runtime, t.repo, { vars: { resume_note } }),
      );

      const primaryPrompt = promptWithMap(t.a.calls[0]!);
      expect(
        expectNotedAsk(
          t.b.calls[0]!,
          resumeNote(t.runtime.prompts, "fallback").trim(),
          ["You implement one task", "- worktree: `/wt/a`"],
        ),
      ).toBe(primaryPrompt);
    } finally {
      cleanupFlowRepo(t.repo);
    }
  });
}

function registerFallbackPromptRepairAfterEdits(): void {
  it("sends the note when a repair falls over after earlier edits", async () => {
    const t = await tierRuntime({
      harness: "a",
      model: "ma",
      fallbacks: [{ harness: "b", model: "mb" }],
    });
    try {
      const base = t.repo.git(["rev-parse", "HEAD"]).stdout.trim();
      t.a.script((req) => {
        fs.writeFileSync(path.join(req.cwd!, "edited.txt"), "edit\n", "utf8");
        return fakeTurnResult(req);
      });
      t.a.scriptResult(quota());
      deliverOnB(t.b);

      await runAgentTurn(t.runtime, spec(t.runtime, t.repo, { base }));

      const repairCall = t.a.calls[1]!;
      const repairPrompt = promptWithMap(repairCall);
      const outcomePath = repairCall.outcomePath!;
      const repairLine = repairPrompt
        .split("\n")
        .find(
          (line) =>
            line.includes(outcomePath) &&
            !line.trimStart().startsWith("- outcome:"),
        );
      expect(repairLine).toBeDefined();
      const fallbackPrompt = expectNotedAsk(
        t.b.calls[0]!,
        resumeNote(t.runtime.prompts, "fallback").trim(),
        [outcomePath, repairLine!],
      );
      expect(fallbackPrompt).not.toBe(repairPrompt);
    } finally {
      cleanupFlowRepo(t.repo);
    }
  });
}

function registerEditedFallbackNearCapNote(): void {
  it("maps an edited fallback note inside the near-cap ask", async () => {
    const t = await tierRuntime({
      harness: "a",
      model: "ma",
      fallbacks: [{ harness: "b", model: "mb" }],
    });
    const fixtureDir = makeTmp("factory-turn-map-overlay-");
    try {
      fs.mkdirSync(path.join(fixtureDir, "top", "messages"), {
        recursive: true,
      });
      fs.writeFileSync(
        path.join(fixtureDir, "top", "messages", "resume.md"),
        "- resume: assess status first, keep going\n",
        "utf8",
      );
      fs.writeFileSync(
        path.join(fixtureDir, "top", "messages", "turn-map-instruction.md"),
        "Context map prepared for you: `{{context_map_path}}` Read §{{context_map_instruction_section}} in that map in full before acting.\n- worktree: `{{context_map_cwd}}`\n- outcome: `{{outcome_path}}`\n",
        "utf8",
      );
      fs.writeFileSync(
        path.join(fixtureDir, "top", "messages", "turn-map.md"),
        "# Turn context map\n- worktree: `{{context_map_cwd}}`\n- outcome: `{{outcome_path}}`\n{{context_map_sections}}\n",
        "utf8",
      );
      const buildOverlay = (pad: number) =>
        loadPromptLibrary({
          builtinDir: fixtureDir,
          overrides: {
            "top/initial/implementer": `${"x".repeat(pad)}\n- worktree: \`{{worktree}}\`\n- findings: \`{{findings}}\`\n`,
          },
          defaults: { ...t.runtime.prompts.defaults },
        });
      const base = buildOverlay(0);
      const note = resumeNote(base, "fallback").trim();
      expect(note.length).toBeGreaterThan(0);
      const probe = base.child(implementerVars).render("implementer");
      const targetBytes =
        TURN_MAP_MAX_PROMPT_BYTES -
        Math.max(1, Math.floor(Buffer.byteLength(note, "utf8") / 3));
      const pad = targetBytes - Buffer.byteLength(probe, "utf8");
      expect(pad).toBeGreaterThan(0);
      t.runtime.prompts = buildOverlay(pad);
      expect(
        Buffer.byteLength(
          t.runtime.prompts.child(implementerVars).render("implementer"),
          "utf8",
        ),
      ).toBe(targetBytes);

      const editedPath = path.join(t.repo.dir, "edited.txt");
      const paddedAsk = t.runtime.prompts
        .child(implementerVars)
        .render("implementer")
        .trim();
      let primaryWire = "";
      let primaryMap = "";
      let fallbackPrompt = "";
      let fallbackMap = "";
      t.a.script((req) => {
        primaryWire = req.prompt;
        primaryMap = fs.readFileSync(mapPathOf(req.prompt), "utf8");
        fs.writeFileSync(editedPath, "edit\n", "utf8");
        return fakeTurnResult(req, quota());
      });
      t.b.script((req, ctx) => {
        fallbackPrompt = req.prompt;
        fallbackMap = promptWithMap(req);
        expect(fs.readFileSync(editedPath, "utf8")).toBe("edit\n");
        ctx.writeOutcome(outcome({ summary: "fallback" }));
        return fakeTurnResult(req);
      });

      const result = await runAgentTurn(t.runtime, spec(t.runtime, t.repo));

      expect(t.a.calls).toHaveLength(1);
      expect(t.b.calls).toHaveLength(1);
      expect(Buffer.byteLength(primaryWire, "utf8")).toBeLessThanOrEqual(
        TURN_MAP_MAX_PROMPT_BYTES,
      );
      expect(primaryWire).not.toContain("x".repeat(64));
      expect(primaryMap).toContain("x".repeat(pad));
      expect(primaryMap).toContain(`- worktree: \`${t.repo.dir}\``);
      expect(primaryMap).toContain(paddedAsk);
      expect(primaryMap).not.toContain(note);
      expect(Buffer.byteLength(fallbackPrompt, "utf8")).toBeLessThanOrEqual(
        TURN_MAP_MAX_PROMPT_BYTES,
      );
      expect(fallbackPrompt).not.toContain("x".repeat(64));
      expect(fallbackPrompt).not.toContain(note);
      expect(fallbackMap.split(note)).toHaveLength(2);
      expect(fallbackMap).toContain("x".repeat(pad));
      expect(fallbackMap).toContain(`- worktree: \`${t.repo.dir}\``);
      expect(fs.readFileSync(editedPath, "utf8")).toBe("edit\n");
      expect(result.record.promptBytes).toBe(
        Buffer.byteLength(primaryWire, "utf8"),
      );
      expect(result.record.packBytes).toBe(
        Buffer.byteLength(primaryMap, "utf8"),
      );
      const primaryMapPath = mapPathOf(primaryWire);
      const dispatchedMapPath = mapPathOf(fallbackPrompt);
      expect(primaryMapPath).toBeDefined();
      expect(dispatchedMapPath).toBeDefined();
      expect(primaryMapPath).not.toBe(dispatchedMapPath);
      expect(fs.existsSync(primaryMapPath!)).toBe(false);
      expect(fs.existsSync(dispatchedMapPath!)).toBe(false);
    } finally {
      cleanupFlowRepo(t.repo);
      await cleanup(fixtureDir);
    }
  });
}

describe("fallback tiers assess first", () => {
  registerFallbackPromptAfterEdits();

  registerFallbackPromptWithoutWork();

  registerFallbackPromptPastBase();

  registerFallbackPromptRelaunchAlreadyNoted();

  registerFallbackPromptRepairAfterEdits();

  registerEditedFallbackNearCapNote();
});
