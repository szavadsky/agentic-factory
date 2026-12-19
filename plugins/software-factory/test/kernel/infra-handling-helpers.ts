import fs from "node:fs";
import path from "node:path";
import yaml from "yaml";
import type { FakeHarness } from "../../src/harness/fake/index.js";
import {
  fakeTurnIdentity,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import type { TurnRequest } from "../../src/harness/types.js";
import { infraPath } from "../../src/kernel/infra.js";
import { loadInfraHandling } from "../../src/kernel/infra-handling.js";
import type { KernelRuntime } from "../../src/kernel/types.js";
import type { FlowRepoOptions } from "./s2-helpers.js";
import { whenTurn } from "./s2-helpers.js";
import { outcome } from "./test-env.js";

// Per-test budget scaled to this host's spawn latency (~1.3 s idle, ~10 s loaded under antivirus):
// these dispatch scenarios build a fresh flow repo/runtime per launch (some launch twice) with
// repeated git-worktree spawns before any infra turn; the same fixture's single scenarios in
// infra-host-fault/baseline-pending took 430.35 s / 495.49 s alone on the loaded host, the stop
// scenario here took 887.25 s, and the fallback scenarios overran 900 s bounds in gate waves.
// 1800 s stays bounded for a true hang in the slow suite.
export const TEST_TIMEOUT_MS = 1800_000;

export const ALIASES = {
  architect: { harness: "fake", model: "fake-architect" },
  pm: { harness: "fake", model: "fake-pm" },
  digest: { harness: "fake", model: "fake-digest" },
  implementer: {
    harness: "fake",
    model: "fake-impl",
    fallbacks: [{ model: "fake-impl-b" }],
  },
  "implementer-b": { harness: "fake", model: "fake-impl-b" },
  researcher: { harness: "fake", model: "fake-research" },
  reviewer: { harness: "fake", model: "fake-review" },
  qa: { harness: "fake", model: "fake-qa" },
  steward: { harness: "fake", model: "fake-steward" },
  "plan-checker": { harness: "fake", model: "fake-check" },
  intent: { harness: "fake", model: "fake-intent" },
  "plan-reviewer": { harness: "fake", model: "fake-plan-review" },
  "pack-preparer": { harness: "fake", model: "fake-pack-prep" },
} satisfies NonNullable<FlowRepoOptions["aliases"]>;

function writeIncident(
  goalDir: string,
  incident: Record<string, unknown>,
): void {
  fs.writeFileSync(
    infraPath(goalDir),
    yaml.stringify({ gates: [], incident }),
    "utf8",
  );
}

/** One scripted infra turn: optional in-checkout fix, then the incident. */
export function scriptInfra(
  harness: FakeHarness,
  goalDir: string,
  incident: Record<string, unknown>,
  fix?: (cwd: string) => void,
): void {
  harness.script(
    (req, ctx) => {
      if (fix) fix(req.cwd!);
      writeIncident(goalDir, incident);
      ctx.writeOutcome(outcome({ summary: "infra verdict delivered" }));
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "infra" }), fallback: true },
  );
}

/** A committing implement turn; `onCall` runs before the outcome. */
export function scriptImplement(
  harness: FakeHarness,
  onCall?: (call: number, cwd: string, slug: string, model: string) => void,
): () => number {
  let calls = 0;
  harness.script(
    (req: TurnRequest, ctx: { writeOutcome(value: unknown): void }) => {
      calls += 1;
      const slug = fakeTurnIdentity(req).slug ?? "a";
      fs.writeFileSync(path.join(req.cwd!, `${slug}.txt`), `v${calls}\n`, {
        encoding: "utf8",
      });
      onCall?.(calls, req.cwd!, slug, req.model.id);
      ctx.writeOutcome(
        outcome({
          summary: `implemented ${calls}`,
          changeSummary: `write ${slug}.txt`,
        }),
      );
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "implement" }), fallback: true },
  );
  return () => calls;
}

export function incidentState(recordsDir: string) {
  return loadInfraHandling(recordsDir);
}

export function infraCalls(harness: FakeHarness): number {
  return harness.calls.filter((call) => fakeTurnIdentity(call).step === "infra")
    .length;
}

export function repoGate(cwd: string, id: string, command: string): void {
  const file = path.join(cwd, ".factory", "repo.yaml");
  const config = yaml.parse(fs.readFileSync(file, "utf8")) as {
    gates?: { id: string; command: string }[];
  };
  config.gates = (config.gates ?? []).map((gate) =>
    gate.id === id ? { ...gate, command } : gate,
  );
  fs.writeFileSync(file, yaml.stringify(config), "utf8");
}

export function grepChecks(
  records: Awaited<ReturnType<KernelRuntime["store"]["listRecords"]>>,
  slug: string,
) {
  return records
    .filter((record) => record.slug === slug && record.step === "checks")
    .at(-1);
}
