import fs from "node:fs";
import { describe, expect, it } from "bun:test";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import type {
  SessionRef,
  TurnRequest,
  TurnResult,
} from "../../src/harness/types.js";
import { runAgentTurn } from "../../src/kernel/agent.js";
import { TURN_MAP_MAX_PROMPT_BYTES } from "../../src/kernel/agent/turn-map.js";
import { resolveTurn } from "../../src/kernel/flow-context.js";
import { resumeNote } from "../../src/kernel/flow-context-sessions.js";
import { cleanupFlowRepo, makeRuntime, setupFlowRepo } from "./s2-helpers.js";
import { large, mapPathOf, promptWithMap } from "./turn-map-helpers.js";

const vars = {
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

function refuse(req: Parameters<typeof fakeTurnResult>[0]) {
  return fakeTurnResult(req, { stop: { kind: "refusal", details: "r" } });
}

/** The resumed session every refusal case starts from. */
function resumedSession(cwd: string): SessionRef {
  return {
    harness: "fake",
    id: "resumed-1",
    cwd,
    model: { id: "fake-impl" },
    lastRequestStartedAt: new Date().toISOString(),
    retentionTier: "short",
    compacted: false,
  };
}

/**
 * Infra without a session, the way an adapter that never minted one reports
 * it; FakeHarness always answers with a session.
 */
class NoSessionInfraHarness extends FakeHarness {
  override async turn(req: TurnRequest): Promise<TurnResult> {
    const result = await super.turn(req);
    if (result.stop.kind !== "infra") return result;
    const sessionless = { ...result };
    delete sessionless.session;
    return sessionless;
  }
}

async function setup() {
  const { repo, goal } = setupFlowRepo();
  const fake = new FakeHarness({ id: "fake" });
  const runtime = await makeRuntime(repo, goal, { fake });
  const resumed = resumedSession(repo.dir);
  const turn = (session?: SessionRef) =>
    runAgentTurn(runtime, {
      target: resolveTurn(runtime, "implementer", "implementer"),
      cwd: repo.dir,
      meta: { iteration: 1, slug: "a", step: "implement", round: 2 },
      vars,
      expectation: "any",
      ...(session ? { session } : {}),
    });
  return { repo, fake, resumed, turn };
}

/** A three-leg chain on one harness, so every leg could resume the prior session. */
async function chainSetup() {
  const { repo, goal } = setupFlowRepo();
  const fake = new NoSessionInfraHarness({ id: "fake" });
  const runtime = await makeRuntime(repo, goal, { fake });
  const target = {
    ...resolveTurn(runtime, "implementer", "implementer"),
    tiers: [
      { harness: fake, model: { id: "fake-impl" } },
      { harness: fake, model: { id: "fake-impl-2" } },
      { harness: fake, model: { id: "fake-impl-3" } },
    ],
  };
  const turn = (session?: SessionRef) =>
    runAgentTurn(runtime, {
      target,
      cwd: repo.dir,
      meta: { iteration: 1, slug: "a", step: "implement", round: 2 },
      vars,
      expectation: "any",
      ...(session ? { session } : {}),
    });
  return { repo, fake, resumed: resumedSession(repo.dir), turn };
}

describe("refusing resumed chain leg", () => {
  it("serves a fresh retry in one turn with both attempts recorded", async () => {
    const { repo, fake, resumed, turn } = await setup();
    try {
      fake.script(refuse);
      fake.script((req, ctx) => {
        ctx.writeOutcome({ status: "done", summary: "fresh served" });
        return fakeTurnResult(req);
      });
      const result = await turn(resumed);
      expect(fake.calls).toHaveLength(2);
      expect(fake.calls[0]!.session?.id).toBe("resumed-1");
      expect(fake.calls[1]!.session).toBeUndefined();
      expect(result.record.stop?.kind).toBe("done");
      expect(result.record.attempts?.map((a) => a.stop.kind)).toEqual([
        "refusal",
        "done",
      ]);
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("retries once only: a second refusal ends refused with both attempts", async () => {
    const { repo, fake, resumed, turn } = await setup();
    try {
      fake.script(refuse);
      fake.script(refuse);
      const result = await turn(resumed);
      expect(fake.calls).toHaveLength(2);
      expect(result.record.stop?.kind).toBe("refusal");
      expect(result.record.attempts).toHaveLength(2);
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("starts the next leg fresh and never re-offers the refused session", async () => {
    const { repo, fake, resumed, turn } = await chainSetup();
    try {
      fake.script(refuse);
      fake.script((req) =>
        fakeTurnResult(req, {
          stop: { kind: "infra", cause: "crash", details: "retry died" },
        }),
      );
      fake.script((req) =>
        fakeTurnResult(req, {
          stop: { kind: "infra", cause: "crash", details: "next leg died" },
        }),
      );
      fake.script((req, ctx) => {
        ctx.writeOutcome({ status: "done", summary: "next legs fresh" });
        return fakeTurnResult(req);
      });
      const result = await turn(resumed);
      expect(fake.calls).toHaveLength(4);
      expect(fake.calls[0]!.session?.id).toBe("resumed-1");
      expect(fake.calls[1]!.session).toBeUndefined();
      expect(fake.calls[2]!.session).toBeUndefined();
      expect(fake.calls[3]!.session).toBeUndefined();
      expect(result.record.stop?.kind).toBe("done");
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("never retries a refusal of a fresh session", async () => {
    const { repo, fake, turn } = await setup();
    try {
      fake.script(refuse);
      const result = await turn();
      expect(fake.calls).toHaveLength(1);
      expect(result.record.stop?.kind).toBe("refusal");
      expect(result.record.attempts).toHaveLength(1);
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("maps the refused-resume fresh retry note inside its map", async () => {
    const { repo, goal } = setupFlowRepo();
    const fake = new FakeHarness({ id: "fake" });
    const runtime = await makeRuntime(repo, goal, { fake });
    const resumed = resumedSession(repo.dir);
    try {
      const note = resumeNote(runtime.prompts, "fallback").trim();
      expect(note.length).toBeGreaterThan(0);
      const frontPack = large("REFUSEPACK");
      const findings = large("REFUSEFIND");
      let firstPrompt = "";
      let firstMap = "";
      let freshPrompt = "";
      let freshMap = "";
      fake.script((req) => {
        firstPrompt = req.prompt;
        firstMap = fs.readFileSync(mapPathOf(req.prompt), "utf8");
        return refuse(req);
      });
      fake.script((req, ctx) => {
        freshPrompt = req.prompt;
        freshMap = fs.readFileSync(mapPathOf(req.prompt), "utf8");
        ctx.writeOutcome({ status: "done", summary: "fresh served" });
        return fakeTurnResult(req);
      });
      const result = await runAgentTurn(runtime, {
        target: resolveTurn(runtime, "implementer", "implementer"),
        cwd: repo.dir,
        meta: { iteration: 1, slug: "a", step: "implement", round: 2 },
        vars: { ...vars, front_pack: frontPack, findings },
        expectation: "any",
        session: resumed,
      });
      expect(fake.calls).toHaveLength(2);
      expect(fake.calls[0]!.session?.id).toBe("resumed-1");
      expect(fake.calls[1]!.session).toBeUndefined();
      expect(Buffer.byteLength(firstPrompt, "utf8")).toBeLessThanOrEqual(
        TURN_MAP_MAX_PROMPT_BYTES,
      );
      expect(Buffer.byteLength(freshPrompt, "utf8")).toBeLessThanOrEqual(
        TURN_MAP_MAX_PROMPT_BYTES,
      );
      expect(promptWithMap(fake.calls[0]!)).toContain(
        "continuing this session",
      );
      const freshVisible = promptWithMap(fake.calls[1]!);
      expect(freshVisible).not.toContain("continuing this session");
      expect(freshVisible).toContain("You implement one task");
      expect(freshVisible).toContain(frontPack);
      expect(freshVisible).toContain(findings);
      expect(freshVisible).toContain("- worktree: `/wt/a`");
      expect(freshPrompt).not.toContain(note);
      expect(freshMap.split(note)).toHaveLength(2);
      expect(result.record.promptBytes).toBe(
        Buffer.byteLength(firstPrompt, "utf8"),
      );
      expect(result.record.packBytes).toBe(Buffer.byteLength(firstMap, "utf8"));
      expect(fs.existsSync(mapPathOf(firstPrompt))).toBe(false);
      expect(fs.existsSync(mapPathOf(freshPrompt))).toBe(false);
    } finally {
      cleanupFlowRepo(repo);
    }
  });
});
