import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { removeTreeSync } from "../src/core/fs-retry.js";
import {
  FakeHarness,
  fakeTurnIdentity,
  fakeTurnResult,
} from "../src/harness/fake/fake-harness.js";
import type { Stop, TurnRequest } from "../src/harness/types.js";
import { makeTmp } from "./helpers/tmp.js";
import { scriptKernelRoleFallbacks } from "./kernel/fake-defaults.js";

const model = { id: "test/model", effort: "high" };

function request(overrides: Partial<TurnRequest> = {}): TurnRequest {
  return {
    model,
    cwd: os.tmpdir(),
    prompt: "do the thing",
    timeouts: { responseMs: 0, noProgressMs: 1_000, abortMs: 5_000 },
    ...overrides,
  };
}

function tempDir(): string {
  return makeTmp("fake-harness-");
}

describe("FakeHarness (kernel contract)", () => {
  fakeHarnessKernelContractPart1();
  fakeHarnessKernelContractPart2();
  fakeHarnessKernelContractPart3();
  fakeHarnessKernelContractPart4();
  fakeHarnessKernelContractPart5();
  fakeHarnessKernelContractPart6();
  fakeHarnessKernelContractPart7();
  fakeHarnessKernelContractPart8();
});

function fakeHarnessKernelContractPart1() {
  it("reports its id and configured caps", async () => {
    const harness = new FakeHarness({
      id: "fake-test",
      caps: { compact: "server" },
      probe: { effort: ["low", "high"] },
    });
    const caps = await harness.caps(model);
    expect(harness.id).toBe("fake-test");
    expect(caps.compact).toBe("server");
    expect(caps.usage.cache).toBe(true);
    expect((await harness.probe!(model)).effort).toEqual(["low", "high"]);
  });

  it("leaves the probe absent unless a canned answer is given", async () => {
    expect(new FakeHarness({ id: "plain" }).probe).toBeUndefined();
    const harness = new FakeHarness({
      id: "probed",
      probe: { effort: null },
    });
    expect((await harness.probe!({ id: "any" })).effort).toBeNull();
  });

  it("returns a completed TurnResult and creates session ids for fresh turns", async () => {
    const harness = new FakeHarness();
    harness.script((req) =>
      fakeTurnResult(req, {
        text: "hello",
        usage: { in: 10, cacheRead: 4, out: 3, costUsd: 0.02 },
      }),
    );

    const res = await harness.turn(request());

    expect(res.stop).toEqual({ kind: "done" });
    expect(res.text).toBe("hello");
    expect(res.usage).toEqual({
      in: 10,
      cacheRead: 4,
      cacheWrite5m: 0,
      cacheWrite1h: 0,
      out: 3,
      reasoningOut: 0,
      costUsd: 0.02,
    });
    expect(res.session?.id).toMatch(/^fake-session-/);
    expect(res.session?.cwd).toBe(os.tmpdir());
    expect(res.session?.model).toEqual(model);
    expect(res.model).toEqual(model);
    expect(res.attempts).toEqual([
      { model, stop: { kind: "done" }, usage: res.usage },
    ]);
    expect(harness.calls).toHaveLength(1);
  });
}

function fakeHarnessKernelContractPart2() {
  it("forwards the fallback chain and reports the model actually used", async () => {
    const fallback = { id: "test/backup" };
    const harness = new FakeHarness();
    let seen: TurnRequest["fallbacks"];
    harness.script((req) => {
      seen = req.fallbacks;
      return fakeTurnResult(req, { model: fallback, text: "from backup" });
    });

    const res = await harness.turn(request({ fallbacks: [fallback] }));
    expect(seen).toEqual([fallback]);
    expect(res.model).toEqual(fallback);
    expect(res.attempts?.[0]?.model).toEqual(fallback);
  });

  it("keeps a resumed session id and gives distinct fresh ids", async () => {
    const harness = new FakeHarness();
    harness.script((req) => fakeTurnResult(req));
    harness.script((req) => fakeTurnResult(req));
    harness.script((req) => fakeTurnResult(req));

    const first = await harness.turn(request());
    const second = await harness.turn(request());
    expect(first.session?.id).not.toBe(second.session?.id);

    const resumed = await harness.turn(request({ session: first.session }));
    expect(resumed.session?.id).toBe(first.session?.id);
    expect(resumed.session?.model).toEqual(model);
  });
}

function fakeHarnessKernelContractPart3() {
  it("runs file side effects in cwd and writes the outcome file", async () => {
    const dir = tempDir();
    const outcomePath = path.join(dir, "outcome.json");
    const harness = new FakeHarness();
    harness.script((req, ctx) => {
      fs.writeFileSync(path.join(req.cwd, "implemented.txt"), "done");
      ctx.writeOutcome({ status: "done", summary: "implemented" });
      return fakeTurnResult(req, {
        text: "wrote files",
        usage: { in: 1, out: 2 },
      });
    });

    try {
      const res = await harness.turn(request({ cwd: dir, outcomePath }));

      expect(fs.readFileSync(path.join(dir, "implemented.txt"), "utf8")).toBe(
        "done",
      );
      expect(JSON.parse(fs.readFileSync(outcomePath, "utf8"))).toEqual({
        status: "done",
        summary: "implemented",
      });
      expect(res.text).toBe("wrote files");
      expect(res.usage.in).toBe(1);
    } finally {
      removeTreeSync(dir);
    }
  });
}

function fakeHarnessKernelContractPart4() {
  it("passes through every scripted stop, including each infra cause", async () => {
    const stops: Stop[] = [
      { kind: "cancelled" },
      { kind: "refusal", details: "policy" },
      { kind: "truncated", cause: "max-tokens" },
      { kind: "truncated", cause: "turn-limit" },
      { kind: "infra", cause: "quota" },
      { kind: "infra", cause: "rate" },
      { kind: "infra", cause: "auth" },
      { kind: "infra", cause: "crash" },
      { kind: "infra", cause: "overflow" },
      { kind: "infra", cause: "timeout" },
    ];
    const harness = new FakeHarness();
    for (const stop of stops) {
      harness.scriptResult({ stop, text: stop.kind, usage: { in: 7, out: 5 } });
    }

    for (const stop of stops) {
      const res = await harness.turn(request());
      expect(res.stop).toEqual(stop);
      expect(res.usage.in).toBe(7);
      expect(res.usage.out).toBe(5);
    }
  });

  it("compacts a session when asked", async () => {
    const harness = new FakeHarness();
    harness.scriptResult({});
    const res = await harness.turn(request());
    const compacted = await harness.compact(res.session!);

    expect(compacted.session.compacted).toBe(true);
    expect(compacted.session.id).toBe(res.session!.id);
    expect(compacted.usage?.cacheRead).toBeGreaterThan(0);
    expect(harness.compactions).toHaveLength(1);
    expect(harness.knownSessions().get(compacted.session.id)?.compacted).toBe(
      true,
    );
  });
}

function fakeHarnessKernelContractPart5() {
  it("fails loudly when a turn was not scripted", async () => {
    const harness = new FakeHarness();
    await expect(harness.turn(request())).rejects.toThrow(
      "FakeHarness: no scripted turn",
    );
  });
}

function fakeHarnessKernelContractPart6() {
  it("routes bound handlers by request identity no matter which turn calls first", async () => {
    const dir = tempDir();
    try {
      const harness = new FakeHarness();
      harness.script(
        (req) => fakeTurnResult(req, { text: "alpha implement" }),
        { when: (req) => fakeTurnIdentity(req).slug === "alpha" },
      );
      harness.script((req) => fakeTurnResult(req, { text: "beta implement" }), {
        when: (req) => fakeTurnIdentity(req).slug === "beta",
      });
      const alphaReq = request({
        cwd: dir,
        outcomePath: path.join(
          dir,
          "records/00001-i1-alpha-implement-r1/outcome.yaml",
        ),
      });
      const betaReq = request({
        cwd: dir,
        outcomePath: path.join(
          dir,
          "records/00002-i1-beta-implement-r1/outcome.yaml",
        ),
      });

      // Beta calls first: alpha's bound handler must not be consumed by it.
      const [beta, alpha] = await Promise.all([
        harness.turn(betaReq),
        harness.turn(alphaReq),
      ]);
      expect(beta.text).toBe("beta implement");
      expect(alpha.text).toBe("alpha implement");
    } finally {
      removeTreeSync(dir);
    }
  });
}

function fakeHarnessKernelContractPart7() {
  it("serves a bound fallback before an unbound script, but explicit bindings win", async () => {
    const harness = new FakeHarness();
    harness.script((req) => fakeTurnResult(req, { text: "review default" }), {
      when: (req) => fakeTurnIdentity(req).step === "planreview",
      fallback: true,
    });
    harness.script((req) => fakeTurnResult(req, { text: "pm positional" }), {
      when: (req) => fakeTurnIdentity(req).step === "pm",
    });
    harness.script((req) => fakeTurnResult(req, { text: "review explicit" }), {
      when: (req) =>
        fakeTurnIdentity(req).step === "planreview" &&
        fakeTurnIdentity(req).slug === undefined,
    });

    const review = await harness.turn(
      request({
        outcomePath: "/tmp/records/00001-i1-planreview-r1/outcome.yaml",
      }),
    );
    const pm = await harness.turn(
      request({ outcomePath: "/tmp/records/00002-i1-pm-r1/outcome.yaml" }),
    );
    expect(review.text).toBe("review explicit");
    expect(pm.text).toBe("pm positional");

    // The fallback remains after use and serves requests no explicit binding
    // claims, while the unbound PM script above was not consumed by review.
    const alphaReview = await harness.turn(
      request({
        outcomePath: "/tmp/records/00003-i1-alpha-planreview-r1/outcome.yaml",
      }),
    );
    const betaReview = await harness.turn(
      request({
        outcomePath: "/tmp/records/00004-i1-beta-planreview-r1/outcome.yaml",
      }),
    );
    expect(alphaReview.text).toBe("review default");
    expect(betaReview.text).toBe("review default");
  });
}

function fakeHarnessKernelContractPart8() {
  it("fails an unmatched request naming its slug and step", async () => {
    const harness = new FakeHarness();
    harness.script((req) => fakeTurnResult(req), {
      when: (req) => fakeTurnIdentity(req).slug === "alpha",
    });
    const err = await harness
      .turn(
        request({
          outcomePath: "/tmp/records/00009-i1-beta-review-r2/outcome.yaml",
        }),
      )
      .then(
        () => null,
        (thrown: unknown) => thrown as Error,
      );
    expect(err?.message).toContain("FakeHarness: no scripted turn");
    expect(err?.message).toContain("00009-i1-beta-review-r2");
    expect(err?.message).toContain('slug "beta"');
    expect(err?.message).toContain('step "review"');
  });

  it("streams usage and completed attempts through TurnRequest callbacks", async () => {
    const harness = new FakeHarness();
    const seenUsage: unknown[] = [];
    const seenAttempts: unknown[] = [];
    harness.script((req, ctx) => {
      ctx.streamAttempt({
        model,
        stop: { kind: "infra", cause: "rate" },
        usage: { in: 5, out: 2 },
      });
      ctx.streamUsage({ in: 10, out: 4 });
      return fakeTurnResult(req);
    });

    await harness.turn(
      request({
        onUsage: (usage) => seenUsage.push(usage),
        onAttempt: (attempt) => seenAttempts.push(attempt),
      }),
    );
    expect(seenAttempts).toHaveLength(1);
    expect(seenUsage).toHaveLength(1);
  });

  it("recognizes a dashed settler step only when supplied as an argument", () => {
    const req = request({
      outcomePath:
        "/tmp/records/00007-i1-alpha-stopped-task-settler-r1/outcome.yaml",
    });
    expect(fakeTurnIdentity(req, "stopped-task-settler")).toEqual({
      record: "00007-i1-alpha-stopped-task-settler-r1",
      slug: "alpha",
      step: "stopped-task-settler",
    });
    expect(fakeTurnIdentity(req)).toEqual({
      record: "00007-i1-alpha-stopped-task-settler-r1",
      slug: "alpha-stopped-task",
      step: "settler",
    });
  });

  it("scripts kernel-role fallbacks for a dashed stopped-task settler", async () => {
    const dir = tempDir();
    const outcomePath = path.join(
      dir,
      "records/00007-i1-alpha-stopped-task-settler-r1/outcome.yaml",
    );
    try {
      const harness = new FakeHarness();
      scriptKernelRoleFallbacks(harness);
      await harness.turn(request({ cwd: dir, outcomePath }));

      expect(JSON.parse(fs.readFileSync(outcomePath, "utf8"))).toMatchObject({
        ending: { ending: "integrate" },
        verdict: "reject",
      });
    } finally {
      removeTreeSync(dir);
    }
  });
}
