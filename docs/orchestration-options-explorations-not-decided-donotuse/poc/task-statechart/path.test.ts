import { describe, expect, it } from "bun:test";
import { getShortestPaths } from "@xstate/graph";
import { compileTaskFlow } from "./compile.ts";
import { recordToEvent } from "./classify.ts";
import { loadPackageFlows } from "./simulator.ts";
import { rec, script } from "../../../../plugins/software-factory/test/kernel/helpers.js";

function alphabetFor(flow: any) {
  const ev = (patch: any) => recordToEvent(rec(1, patch), flow);
  const sc = (patch: any) => recordToEvent(script(1, patch), flow);
  const done = (extra: any = {}) => ({
    status: "done" as const,
    summary: "x",
    concerns: [],
    forward: [],
    ...extra,
  });
  return [
    ev({ step: "implement", outcome: done() }),
    ev({ step: "qa", outcome: done({ qa: { verdict: "accept", findings: [] } }) }),
    ev({ step: "qa", outcome: done({ qa: { verdict: "changes", findings: ["f"] } }) }),
    ev({ step: "review", outcome: done({ verdict: "approve" }) }),
    ev({ step: "review", outcome: done({ verdict: "changes", findings: ["f"] }) }),
    ev({ step: "review", outcome: done({ verdict: "reject" }) }),
    sc({ step: "checks", ok: true, checks: [], tree: "t" }),
    sc({
      step: "checks",
      ok: false,
      checks: [
        { name: "unit", ok: false, summary: "exit 1", output: "", fingerprint: "u" },
      ],
    }),
    sc({ step: "merge", ok: true }),
    sc({ step: "merge", ok: false, cause: { kind: "conflict", detail: "p" } }),
    ev({ step: "resolve", outcome: done(), outside: [] }),
    sc({ step: "commit", ok: true }),
    ev({ step: "decide", outcome: done({ verdict: "approve" }) }),
    ev({ step: "decide", outcome: done({ verdict: "changes" }) }),
    ev({ step: "decide", outcome: done({ verdict: "reject" }) }),
  ];
}

describe("@xstate/graph path check", () => {
  it(
    "reports the full-context traversal failure and the finite-alphabet bounded check",
    () => {
      const { flows } = loadPackageFlows();
      const flow = flows["implement-review"]!;
      const machine = compileTaskFlow(flow as never);
      const events = alphabetFor(flow);

      // 1) The API's default machine options serialize the whole snapshot
      // (state value + full context) and inject a bare event for every owned
      // event descriptor not supplied. Over this 15-event alphabet, the
      // context-sensitive state space exceeds the traversal limit.
      let defaultFailure: string | null = null;
      let defaultPaths = -1;
      try {
        const paths = getShortestPaths(machine, { events, limit: 120 });
        defaultPaths = paths.length;
      } catch (err) {
        defaultFailure = err instanceof Error ? err.message : String(err);
      }
      console.log(
        `[path] default-context getShortestPaths(limit=120): paths=${defaultPaths} error=${JSON.stringify(defaultFailure)}`,
      );
      expect(defaultFailure).toBe("Traversal limit exceeded");

      // 2) Boundedness over a finite event alphabet with a coarsened state
      // serializer (control state + capped/relevant context fields): paths
      // stop at a final state or a waiting state (a pending decider signal).
      const c = (s: any) => s?.context ?? {};
      const serializeState = (s: any) =>
        JSON.stringify({
          value: s?.value,
          phase: c(s).phase,
          round: Math.min(c(s).round ?? 0, 8),
          verdict: c(s).verdict,
          pending: c(s).pendingSignal?.kind,
          calls: c(s).calls,
          cr: c(s).changeRequests,
          gfc: c(s).gateFixCount,
          dc: c(s).decideCalls,
          pc: c(s).pendingChecks,
          gateFix: c(s).gateFix,
          resolveRan: c(s).resolveRan,
          due: c(s).dueTarget,
        });
      const isWaitingOrFinal = (s: any) =>
        s?.status === "done" || c(s).pendingSignal != null;
      const started = performance.now();
      const paths = getShortestPaths(machine, {
        events,
        serializeState,
        toState: isWaitingOrFinal,
        limit: 5000,
      });
      const ms = performance.now() - started;
      const maxWeight = Math.max(0, ...paths.map((p) => p.weight));
      const allTerminal = paths.every((p) => isWaitingOrFinal(p.state));
      const kinds: Record<string, number> = {};
      for (const p of paths) {
        const key =
          p.state.status === "done"
            ? `final:${JSON.stringify(p.state.value)}`
            : `waiting:${c(p.state).pendingSignal?.kind}`;
        kinds[key] = (kinds[key] ?? 0) + 1;
      }
      console.log(
        `[path] coarsened getShortestPaths: paths=${paths.length} maxEvents=${maxWeight} allTerminalOrWaiting=${allTerminal} ms=${ms.toFixed(0)} kinds=${JSON.stringify(kinds)}`,
      );
      expect(paths.length).toBeGreaterThan(0);
      expect(allTerminal).toBe(true);
      expect(maxWeight).toBeLessThanOrEqual(30);
    },
    60000,
  );
});
