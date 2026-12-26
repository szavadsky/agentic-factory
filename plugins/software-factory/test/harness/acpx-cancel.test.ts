import { describe, expect, it } from "bun:test";
import path from "node:path";
import { runAcpxTurn } from "../../src/harness/acpx/turn/run.js";
import type { AcpxRuntime } from "../../src/harness/acpx/turn/types.js";
import type { TurnRequest } from "../../src/harness/types.js";
import { waitDead } from "../helpers/process.js";
import { request } from "./acpx-request.js";
import { createAcpxStub } from "./acpx-stub.js";
import type { AcpxStub, AcpxStubOptions } from "./acpx-stub-types.js";

const WINDOWS = process.platform === "win32";
/** Far past the cancel stage's bound, so a loaded host passes and a hang fails. */
const ENDS_WITHIN_MS = 20_000;
const CASE_TIMEOUT_MS = 90_000;
const QUIET = { responseMs: 0, noProgressMs: 60_000, abortMs: 60_000 };
const STARTED = "[[mode:await_cancel_started]]";

function setup(options: AcpxStubOptions = {}) {
  const stub = createAcpxStub(options);
  const dir = path.dirname(stub.binary);
  const runtime: AcpxRuntime = {
    id: "agent-a",
    command: { binary: stub.binary, prefix: [] },
    acpx: { agent: "agent-a" },
    retention: "short",
    sessionDir: dir,
  };
  const turn = (prompt: string, extra: Partial<TurnRequest>) => {
    const req = request(dir, prompt, { timeouts: QUIET, ...extra });
    return runAcpxTurn(runtime, req, req.model);
  };
  return { stub, runtime, turn };
}

const cancels = (stub: AcpxStub) =>
  stub.invocations().filter((args) => args.includes("cancel"));

async function waitForInvocation(stub: AcpxStub, arg: string): Promise<void> {
  const deadline = Date.now() + 30_000;
  while (!stub.invocations().some((args) => args.includes(arg))) {
    if (Date.now() > deadline) throw new Error(`no "${arg}" invocation`);
    await Bun.sleep(20);
  }
}

describe.skipIf(!WINDOWS)("acpx cancel before the kill", () => {
  it(
    "cancels an aborted turn's session",
    async () => {
      const { stub, turn } = setup();
      const controller = new AbortController();
      const pending = turn(STARTED, { signal: controller.signal });
      await waitForInvocation(stub, "-f");
      controller.abort();

      expect((await pending).stop).toEqual({ kind: "cancelled" });
      const [name] = stub.sessionNames();
      expect(stub.cancelledSessions()).toEqual([name as string]);
      expect(cancels(stub)).toHaveLength(1);
      expect(cancels(stub)[0]?.slice(-3)).toEqual([
        "cancel",
        "-s",
        name as string,
      ]);
      expect(await waitDead(stub.pids())).toEqual([]);
    },
    CASE_TIMEOUT_MS,
  );

  for (const [tier, prompt, timeouts] of [
    ["response", "[[mode:await_cancel]]", { ...QUIET, responseMs: 3_000 }],
    ["no-progress", STARTED, { ...QUIET, noProgressMs: 1_500 }],
    ["abort", STARTED, { ...QUIET, abortMs: 4_000 }],
  ] as const) {
    it(
      `cancels on the ${tier} timeout and keeps the timeout stop`,
      async () => {
        const { stub, turn } = setup();
        const { stop } = await turn(prompt, { timeouts });

        expect(stop).toMatchObject({ kind: "infra", cause: "timeout" });
        expect(stop.kind === "infra" ? stop.details : "").toContain(tier);
        expect(stub.cancelledSessions()).toHaveLength(1);
        expect(cancels(stub)).toHaveLength(1);
      },
      CASE_TIMEOUT_MS,
    );
  }

  for (const failure of ["hang", "fail", "cannot start"] as const) {
    it(
      `still ends the turn when the cancel command does: ${failure}`,
      async () => {
        const { stub, runtime, turn } = setup(
          failure === "cannot start" ? {} : { cancel: failure },
        );
        const controller = new AbortController();
        const pending = turn(STARTED, { signal: controller.signal });
        await waitForInvocation(stub, "-f");
        await stub.waitForReady();
        if (failure === "cannot start") {
          runtime.command = {
            binary: path.join(path.dirname(stub.binary), "absent.exe"),
            prefix: [],
          };
        }
        const abortedAt = performance.now();
        controller.abort();

        expect((await pending).stop).toEqual({ kind: "cancelled" });
        expect(performance.now() - abortedAt).toBeLessThan(ENDS_WITHIN_MS);
        expect(stub.cancelledSessions()).toEqual([]);
        expect(await waitDead(stub.pids())).toEqual([]);
      },
      CASE_TIMEOUT_MS,
    );
  }

  it(
    "sends one cancel when an abort arrives during a timeout's cancel",
    async () => {
      const { stub, turn } = setup({ cancel: "hang" });
      const controller = new AbortController();
      const pending = turn(STARTED, {
        signal: controller.signal,
        timeouts: { ...QUIET, abortMs: 3_000 },
      });
      await waitForInvocation(stub, "cancel");
      controller.abort();

      expect((await pending).stop).toMatchObject({
        kind: "infra",
        cause: "timeout",
      });
      expect(cancels(stub)).toHaveLength(1);
    },
    CASE_TIMEOUT_MS,
  );

  it(
    "sends one cancel when a timeout fires during an abort's cancel",
    async () => {
      const { stub, turn } = setup({ cancel: "hang" });
      const controller = new AbortController();
      const pending = turn(STARTED, {
        signal: controller.signal,
        timeouts: { ...QUIET, abortMs: 4_000 },
      });
      await waitForInvocation(stub, "-f");
      controller.abort();

      expect((await pending).stop).toEqual({ kind: "cancelled" });
      expect(cancels(stub)).toHaveLength(1);
    },
    CASE_TIMEOUT_MS,
  );
});

describe.skipIf(WINDOWS)("acpx abort where the kill signal cancels", () => {
  it(
    "spawns no cancel command",
    async () => {
      const { stub, turn } = setup();
      const controller = new AbortController();
      const pending = turn(STARTED, { signal: controller.signal });
      await waitForInvocation(stub, "-f");
      controller.abort();

      expect((await pending).stop).toEqual({ kind: "cancelled" });
      expect(cancels(stub)).toEqual([]);
    },
    CASE_TIMEOUT_MS,
  );
});
