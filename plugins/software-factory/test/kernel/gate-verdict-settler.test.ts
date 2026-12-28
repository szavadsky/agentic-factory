import { describe, expect, it } from "bun:test";
import { decideStep } from "../../src/kernel/pending-signal.js";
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

const aliases = { codereviewer: {}, reviewer: {}, "gate-verdict-settler": {} };

describe("decide step alias", () => {
	it("borrows the review step's role and alias by default", () => {
		const step = decideStep({ steps: [REVIEW] });
		expect(step.alias).toBe("reviewer");
		expect(step.role).toBe("codereviewer");
		expect(resolveRoleAlias(step, aliases)).toBe("codereviewer");
	});

	it("uses the flow decide alias with no borrowed role when configured", () => {
		const flow: FlowDefinition = {
			steps: [REVIEW],
			decide: { changeRequests: 2, alias: "gate-verdict-settler" },
		};
		const step = decideStep(flow);
		expect(step.alias).toBe("gate-verdict-settler");
		expect(step.role).toBeUndefined();
		expect(resolveRoleAlias(step, aliases)).toBe("gate-verdict-settler");
	});
});
