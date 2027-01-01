import { describe, expect, it } from "bun:test";
import { normalizeProcessData } from "../../src/kernel/config/flow-normalize.js";
import { stoppedTaskSettlerStep } from "../../src/kernel/pending-signal.js";
import { resolveRoleAlias } from "../../src/kernel/role-alias.js";
import type { FlowDefinition, FlowStep } from "../../src/kernel/types.js";

const REVIEW: FlowStep = {
  id: "review",
  prompt: "reviewer",
  role: "codereviewer",
  alias: "reviewer",
  review: true,
  deliverable: "verdict",
};

const aliases = { codereviewer: {}, reviewer: {}, "stopped-task-settler": {} };

describe("stopped-task settler step", () => {
  it("borrows the review step's role and alias by default", () => {
    const step = stoppedTaskSettlerStep({ steps: [REVIEW] });
    expect(step.alias).toBe("reviewer");
    expect(step.role).toBe("codereviewer");
    expect(resolveRoleAlias(step, aliases)).toBe("codereviewer");
  });

  it("reads a retired flow settler alias as a stuck target with no borrowed role", () => {
    const data = normalizeProcessData({
      flows: {
        f: {
          steps: [REVIEW],
          "stopped-task-settler": {
            changeRequests: 2,
            alias: "stopped-task-settler",
          },
        },
      },
    }) as { flows: Record<string, FlowDefinition> };
    const step = stoppedTaskSettlerStep(data.flows.f!);
    expect(step.alias).toBe("stopped-task-settler");
    expect(step.role).toBeUndefined();
    expect(resolveRoleAlias(step, aliases)).toBe("stopped-task-settler");
  });

  it("a retired flow settler without an alias borrows the first agent step of a flow with no review step", () => {
    const data = normalizeProcessData({
      flows: {
        f: {
          steps: [
            {
              id: "implement",
              prompt: "implementer",
              role: "codereviewer",
              alias: "implementer",
            },
          ],
          "stopped-task-settler": { changeRequests: 1 },
        },
      },
    }) as { flows: Record<string, FlowDefinition> };
    const step = stoppedTaskSettlerStep(data.flows.f!);
    expect(step.alias).toBe("implementer");
    expect(step.role).toBe("codereviewer");
    expect(step.changes).toEqual({ max: 1 });
  });
});
