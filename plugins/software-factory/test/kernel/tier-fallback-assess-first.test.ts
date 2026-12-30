import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { removeTree } from "../../src/core/fs-retry.js";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { runAgentTurn } from "../../src/kernel/agent.js";
import { resolveTurn } from "../../src/kernel/flow-context.js";
import { resumeNote } from "../../src/kernel/flow-context-sessions.js";
import { loadPrompts } from "../../src/kernel/prompts.js";
import type { KernelRuntime } from "../../src/kernel/types.js";
import { makeTmp } from "../helpers/tmp.js";
import type { TmpRepo } from "../helpers/tmp-repo.js";
import { folderOf, promptWithFolder } from "./launch-folder-helpers.js";
import {
  lastRender,
  type RenderedPrompt,
  recordPromptRenders,
} from "./prompt-render-recorder.js";
import {
  cleanupFlowRepo,
  type FlowRepoOptions,
  makeRuntime,
  setupFlowRepo,
} from "./s2-helpers.js";
import { outcome } from "./test-env.js";

function expectNotedAsk(
  req: { prompt: string },
  note: string,
  markers: readonly string[],
): string {
  const visible = promptWithFolder(req);
  expect(note.length).toBeGreaterThan(0);
  expect(visible.split(note)).toHaveLength(2);
  for (const marker of markers) expect(visible).toContain(marker);
  return visible;
}

const implementerVars = {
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
  rendered: RenderedPrompt[];
}> {
  const { repo, goal } = setupFlowRepo({
    semaphores: [{ name: "overall", max: 2 }],
    limits: { overallSemaphore: "overall" },
    aliases: { ...BASE_ALIASES, implementer },
  });
  const a = new FakeHarness({ id: "a" });
  const b = new FakeHarness({ id: "b" });
  const runtime = await makeRuntime(repo, goal, { a, b });
  const rendered: RenderedPrompt[] = [];
  runtime.prompts = recordPromptRenders(runtime.prompts, rendered);
  return { repo, runtime, a, b, rendered };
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
    ctx.writeOutcome(
      outcome({ ending: { ending: "integrate" }, summary: "done on b" }),
    );
    return fakeTurnResult(req);
  });
}

/** The implementer's ask for a turn with no session to resume. */
function denovoAsk(rendered: readonly RenderedPrompt[]): string {
  return lastRender(rendered, "top/resumed-denovo/implementer");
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

      const primaryPrompt = promptWithFolder(t.a.calls[0]!);
      // The fallback prompt is the primary prompt behind one resume note; the
      // note's wording is the prompts' to change.
      const fallbackPrompt = expectNotedAsk(
        t.b.calls[0]!,
        resumeNote(t.runtime.prompts, "fallback").trim(),
        [denovoAsk(t.rendered), "/g/tasks/a.md", "/wt/a"],
      );
      expect(fallbackPrompt).not.toBe(primaryPrompt);
    } finally {
      cleanupFlowRepo(t.repo);
    }
  });
}

function registerFallbackPromptWithoutWork(): void {
  it("keeps the ask free of a resume note when a fallback follows no work", async () => {
    const t = await tierRuntime({
      harness: "a",
      model: "ma",
      fallbacks: [{ harness: "b", model: "mb" }],
    });
    try {
      t.a.scriptResult(quota());
      deliverOnB(t.b);

      await runAgentTurn(t.runtime, spec(t.runtime, t.repo));

      const fallbackPrompt = promptWithFolder(t.b.calls[0]!);
      expect(fallbackPrompt).not.toContain(
        resumeNote(t.runtime.prompts, "fallback").trim(),
      );
      expect(fallbackPrompt).toContain(denovoAsk(t.rendered));
      expect(fallbackPrompt).not.toBe(promptWithFolder(t.a.calls[0]!));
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

      const primaryPrompt = promptWithFolder(t.a.calls[0]!);
      const fallbackPrompt = expectNotedAsk(
        t.b.calls[0]!,
        resumeNote(t.runtime.prompts, "fallback").trim(),
        [denovoAsk(t.rendered), "/g/tasks/a.md", "/wt/a"],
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

      expectNotedAsk(
        t.b.calls[0]!,
        resumeNote(t.runtime.prompts, "fallback").trim(),
        [denovoAsk(t.rendered), "/wt/a"],
      );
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
      const repairPrompt = promptWithFolder(repairCall);
      const outcomePath =
        /- outcome: `([^`]+)`/.exec(repairCall.prompt)?.[1] ?? "";
      expect(outcomePath).not.toBe("");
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
  it("renders an overlaid launch-folder block with the edited fallback note", async () => {
    const t = await tierRuntime({
      harness: "a",
      model: "ma",
      fallbacks: [{ harness: "b", model: "mb" }],
    });
    const fixtureDir = makeTmp("factory-launch-folder-overlay-");
    try {
      const overlayDir = path.join(fixtureDir, ".factory", "prompts");
      fs.mkdirSync(path.join(overlayDir, "top", "messages"), {
        recursive: true,
      });
      fs.mkdirSync(path.join(overlayDir, "top", "initial"), {
        recursive: true,
      });
      fs.writeFileSync(
        path.join(overlayDir, "top", "messages", "resume.md"),
        "- resume: assess status first, keep going\n",
        "utf8",
      );
      fs.writeFileSync(
        path.join(overlayDir, "top", "messages", "launch-folder.md"),
        "Prepared for this turn: `{{launch_folder}}`\nCUSTOM-FOLDER `{{launch_folder}}` MANIFEST `{{launch_manifest}}` OUTCOME `{{outcome_path}}`\n",
        "utf8",
      );
      fs.writeFileSync(
        path.join(overlayDir, "top", "initial", "implementer.md"),
        "- worktree: `{{worktree}}`\n- findings: `{{findings}}`\n",
        "utf8",
      );
      t.runtime.prompts = loadPrompts(t.runtime.configs.process, fixtureDir, {
        aliases: t.runtime.configs.run.aliases,
        run: t.runtime.configs.run,
        repo: t.runtime.configs.repo,
      });
      const note = resumeNote(t.runtime.prompts, "fallback").trim();
      expect(note.length).toBeGreaterThan(0);
      const editedPath = path.join(t.repo.dir, "edited.txt");
      let primaryWire = "";
      let fallbackPrompt = "";
      t.a.script((req) => {
        primaryWire = req.prompt;
        fs.writeFileSync(editedPath, "edit\n", "utf8");
        return fakeTurnResult(req, quota());
      });
      t.b.script((req, ctx) => {
        fallbackPrompt = req.prompt;
        expect(fs.readFileSync(editedPath, "utf8")).toBe("edit\n");
        ctx.writeOutcome(
          outcome({ ending: { ending: "integrate" }, summary: "fallback" }),
        );
        return fakeTurnResult(req);
      });
      const result = await runAgentTurn(t.runtime, spec(t.runtime, t.repo));
      expect(t.a.calls).toHaveLength(1);
      expect(t.b.calls).toHaveLength(1);
      expect(primaryWire).toContain("CUSTOM-FOLDER");
      expect(primaryWire).not.toContain(note);
      expect(fallbackPrompt).toContain("CUSTOM-FOLDER");
      expect(fallbackPrompt).toContain(note);
      expect(promptWithFolder(t.b.calls[0]!).split(note)).toHaveLength(2);
      expect(folderOf(primaryWire)).toBe(folderOf(fallbackPrompt));
      expect(fs.existsSync(folderOf(primaryWire))).toBe(true);
      expect(result.record.promptBytes).toBe(
        Buffer.byteLength(t.a.calls[0]!.prompt, "utf8"),
      );
      expect(result.record.packBytes).toBeUndefined();
    } finally {
      cleanupFlowRepo(t.repo);
      await removeTree(fixtureDir);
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
