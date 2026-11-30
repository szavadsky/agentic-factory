import { describe, expect, it } from "bun:test";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import type { SessionRef } from "../../src/harness/types.js";
import { runAgentTurn } from "../../src/kernel/agent.js";
import { resolveTurn } from "../../src/kernel/flow-context.js";
import { RESUME_ASK } from "./resume-helpers.js";
import { cleanupFlowRepo, makeRuntime, setupFlowRepo } from "./s2-helpers.js";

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

async function setup() {
  const { repo, goal } = setupFlowRepo();
  const fake = new FakeHarness({ id: "fake" });
  const runtime = await makeRuntime(repo, goal, { fake });
  const resumed: SessionRef = {
    harness: "fake",
    id: "resumed-1",
    cwd: repo.dir,
    model: { id: "fake-impl" },
    lastRequestStartedAt: new Date().toISOString(),
    retentionTier: "short",
    compacted: false,
  };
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
      expect(fake.calls[1]!.prompt).toContain(RESUME_ASK);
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
});
