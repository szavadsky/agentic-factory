import { describe, expect, it, spyOn } from "bun:test";
import path from "node:path";
import { AcpxHarness } from "../../src/harness/acpx/harness.js";
import * as probeCommands from "../../src/harness/acpx/probe-command.js";
import { scanLeg } from "../../src/kernel/preflight-aliases/models.js";
import type { AliasContext } from "../../src/kernel/preflight-aliases/types.js";
import { createAcpxStub } from "./acpx-stub.js";
import type { AcpxStub } from "./acpx-stub-types.js";

function harnessFor(stub: AcpxStub): AcpxHarness {
  return new AcpxHarness({
    retention: "short",
    id: "fake-harness",
    binary: stub.binary,
    sessionDir: path.dirname(stub.binary),
    acpx: { agent: "fake-harness" },
  });
}

function sessionCalls(stub: AcpxStub, verb: "new" | "show" | "close") {
  return stub
    .invocations()
    .filter((args) => args.includes("sessions") && args.includes(verb));
}

describe("acpx merged leg probe", () => {
  it("answers a missing credential from the same session that fails the model probe", async () => {
    const stub = createAcpxStub({
      models: [{ id: "model-a", effort: [] }],
      sessionsNewError:
        "missing credential for agent fake-harness: no credential configured",
    });
    try {
      const res = await harnessFor(stub).probeLeg({ id: "model-a" });
      expect(res.model).toMatchObject({
        ok: false,
        error: expect.stringContaining("missing credential"),
      });
      expect(res.auth).toMatchObject({
        ok: true,
        value: {
          ok: false,
          fault: "config",
          details: expect.stringContaining("missing credential"),
        },
      });
      expect(sessionCalls(stub, "new")).toHaveLength(1);
      expect(sessionCalls(stub, "show")).toHaveLength(0);
      expect(stub.sessionNames()).toEqual([]);
    } finally {
      stub.cleanup();
    }
  });

  it("shares one direct session across probe and auth on failure", async () => {
    const stub = createAcpxStub({
      models: [{ id: "model-a", effort: [] }],
      sessionsNewError:
        "missing credential for agent fake-harness: no credential configured",
    });
    try {
      const harness = harnessFor(stub);
      await expect(harness.probe({ id: "model-a" })).rejects.toThrow(
        "missing credential",
      );
      await expect(harness.auth({ id: "model-a" })).resolves.toMatchObject({
        ok: false,
        fault: "config",
      });
      expect(sessionCalls(stub, "new")).toHaveLength(1);
    } finally {
      stub.cleanup();
    }
  });

  it("answers an unlisted model and its transient auth rejection from one session", async () => {
    const stub = createAcpxStub({
      models: [{ id: "model-a", effort: [] }],
    });
    try {
      const res = await harnessFor(stub).probeLeg({ id: "model-ghost" });
      expect(res.model).toEqual({
        ok: true,
        value: { listed: false, available: ["model-a"], effort: null },
      });
      expect(res.auth).toMatchObject({
        ok: true,
        value: { ok: false, fault: "transient" },
      });
      expect(sessionCalls(stub, "new")).toHaveLength(1);
      expect(stub.sessionNames()).toEqual([]);
    } finally {
      stub.cleanup();
    }
  });

  it("leaves a timed-out merged probe uncertain instead of dead", async () => {
    const stub = createAcpxStub({
      models: [{ id: "model-a", effort: [] }],
    });
    const spy = spyOn(probeCommands, "runProbeCommand").mockResolvedValue({
      code: null,
      stdout: "",
      stderr: "",
      timedOut: true,
      aborted: false,
    });
    try {
      const ctx: AliasContext = {
        files: {} as AliasContext["files"],
        harnesses: new Map([["fake-harness", harnessFor(stub)]]),
        unavailable: new Set(),
        probeCache: new Map(),
        authCache: new Map(),
        legProbeCache: new Map(),
      };
      const leg = await scanLeg(ctx, {
        key: "aliases.pm",
        harness: "fake-harness",
        model: "model-a",
        label: "model",
      });
      expect(spy).toHaveBeenCalledTimes(1);
      expect(leg.issues.map((issue) => issue.kind)).toEqual([
        "uncertain",
        "uncertain",
      ]);
      for (const issue of leg.issues) {
        expect(issue.message).toContain("timed out creating a session");
      }
    } finally {
      spy.mockRestore();
      stub.cleanup();
    }
  });
});
