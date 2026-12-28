import { describe, expect, it } from "bun:test";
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

  it("uses the flow settler alias with no borrowed role when configured", () => {
    const flow: FlowDefinition = {
      steps: [REVIEW],
      "stopped-task-settler": {
        changeRequests: 2,
        alias: "stopped-task-settler",
      },
    };
    const step = stoppedTaskSettlerStep(flow);
    expect(step.alias).toBe("stopped-task-settler");
    expect(step.role).toBeUndefined();
    expect(resolveRoleAlias(step, aliases)).toBe("stopped-task-settler");
  });
});
