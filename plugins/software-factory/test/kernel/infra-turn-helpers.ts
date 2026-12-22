import fs from "node:fs";
import path from "node:path";
import yaml from "yaml";
import { fakeTurnResult } from "../../src/harness/fake/index.js";
import type { FakeHarness } from "../../src/harness/fake/index.js";
import type { SessionRef, TurnRequest } from "../../src/harness/types.js";
import { contextPackRelPath } from "../../src/kernel/context-pack.js";
import { infraPath } from "../../src/kernel/infra.js";
import { whenTurn } from "./s2-helpers.js";
import { outcome } from "./test-env.js";
import { promptWithFolder } from "./launch-folder-helpers.js";

/** A fake-harness session ref as a recorded infra turn would leave one. */
export function fakeSession(
  id: string,
  dir: string | undefined,
  req: TurnRequest,
): SessionRef {
  return {
    harness: "fake",
    id,
    dir,
    cwd: req.cwd,
    model: req.model,
    lastRequestStartedAt: new Date().toISOString(),
    retentionTier: "short",
    compacted: false,
  };
}

/** An annotated intent keeps the front turn on infra, not slug triage. */
export function scriptBiggerFront(harness: FakeHarness, goalDir: string): void {
  fs.writeFileSync(
    path.join(goalDir, "intent.md"),
    "# Goal\n\n[[Demo]] Test goal.\n",
    "utf8",
  );
  harness.script(
    (req, ctx) => {
      const pack = path.join(goalDir, contextPackRelPath(1));
      fs.mkdirSync(path.dirname(pack), { recursive: true });
      fs.writeFileSync(pack, "# Front pack\n\nindex\n", "utf8");
      fs.writeFileSync(
        path.join(goalDir, "class.yaml"),
        "class: bigger\n",
        "utf8",
      );
      ctx.writeOutcome(outcome({ summary: "classified bigger" }));
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "front" }) },
  );
}

export interface InfraCapture {
  calls: number;
  prompt: string;
}

/** Scripts an infra turn that records the request and adjudicates an exception. */
export function scriptInfraVerdict(
  harness: FakeHarness,
  goalDir: string,
  incident: Record<string, unknown>,
  capture: InfraCapture,
): void {
  harness.script(
    (req, ctx) => {
      capture.calls += 1;
      capture.prompt = promptWithFolder(req);
      fs.writeFileSync(
        infraPath(goalDir),
        yaml.stringify({ gates: [], incident }),
        "utf8",
      );
      ctx.writeOutcome(outcome({ summary: "kernel exception adjudicated" }));
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "infra" }) },
  );
}

/** An implement turn that throws like a kernel exception in dispatch. */
export function scriptThrowingImplement(
  harness: FakeHarness,
  capture: { calls: number },
  opts: { fallback?: boolean } = {},
): void {
  harness.script(
    () => {
      capture.calls += 1;
      throw new Error("simulated kernel throw");
    },
    {
      when: whenTurn({ slug: "alpha", step: "implement" }),
      fallback: opts.fallback ?? false,
    },
  );
}
