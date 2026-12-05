import fs from "node:fs";
import path from "node:path";
import {
  type FakeHarness,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { contextPackRelPath } from "../../src/kernel/context-pack.js";
import type { KernelRuntime } from "../../src/kernel/types.js";
import { whenTurn } from "./s2-helpers.js";
import { outcome } from "./test-env.js";

export function scriptBoundaryFollowThrough(
  harness: FakeHarness,
  runtime: KernelRuntime,
): void {
  harness.script(
    (req, ctx) => {
      fs.appendFileSync(
        path.join(runtime.store.goalDir, "plan.md"),
        "\n## architect edit\n",
        "utf8",
      );
      ctx.writeOutcome(outcome({ summary: "planned", decision: "continue" }));
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "architect" }) },
  );
  harness.script(
    (req, ctx) => {
      ctx.writeOutcome(outcome({ summary: "no tasks to file" }));
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "pm" }) },
  );
}

export function ingestionTrivialFront(
  goalDir: string,
  slug: string,
): (
  req: Parameters<FakeHarness["turn"]>[0],
  ctx: { writeOutcome(v: unknown): void },
) => Promise<ReturnType<typeof fakeTurnResult>> {
  return (req, ctx) => {
    const pack = path.join(goalDir, contextPackRelPath(1));
    fs.mkdirSync(path.dirname(pack), { recursive: true });
    fs.writeFileSync(pack, "# Front pack\n", "utf8");
    fs.writeFileSync(
      path.join(goalDir, "class.yaml"),
      `class: trivial\nslug: ${slug}\n`,
      "utf8",
    );
    ctx.writeOutcome(outcome({ summary: "classified trivial" }));
    return Promise.resolve(fakeTurnResult(req));
  };
}
