/** Delivery items of one execution review: read, first problem, expand. */

import fs from "node:fs";
import path from "node:path";
import type { StepEnv, StepCheck } from "./acceptance/types.js";
import { CICD_REPAIR_TYPE } from "./cicd-repair-types.js";
import {
	carryDesign,
	designPlanFor,
	hasDesignHeading,
	replaceTaskBody,
	resolveDesign,
} from "./task-design.js";
import type { ExecutionReview, State, TaskFile } from "./types.js";

export type ReviewCheck = Extract<StepCheck, { kind: "execution-review" }>;
export type ReviewDecision = ExecutionReview["decisions"][number];

export interface Item {
	slug: string;
	text?: string;
	task?: TaskFile;
	before?: TaskFile;
	decision?: ReviewDecision;
	decisionIndex?: number;
	decisionCount: number;
	parseError?: string;
	rejected: boolean;
}

export function readDeliveredFiles(queueDir: string): Map<string, string> {
	const files = new Map<string, string>();
	let entries: fs.Dirent[];
	try {
		entries = fs.readdirSync(queueDir, { withFileTypes: true });
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return files;
		throw err;
	}
	for (const entry of entries) {
		if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
		const slug = entry.name.slice(0, -".md".length);
		files.set(slug, fs.readFileSync(path.join(queueDir, entry.name), "utf8"));
	}
	return files;
}

function notChangeable(
	slug: string,
	task: TaskFile,
	state: Pick<State, "tasks">,
): string | undefined {
	const at = state.tasks[slug];
	if (task.type === CICD_REPAIR_TYPE)
		return `task "${slug}" is kernel-owned; the tech lead changes only tasks it does not own`;
	if (at?.started === true || at?.status === "running")
		return `task "${slug}" has started; the tech lead changes only tasks that have not`;
	if (at !== undefined && at.status !== "pending" && at.status !== "ready")
		return `task "${slug}" has ended; the tech lead changes only tasks that have not`;
	return undefined;
}

/** The first problem with one delivered task/decision item, if any. */
export function itemProblem(
	item: Item,
	check: ReviewCheck,
	liveTexts: ReadonlyMap<string, string>,
): string | undefined {
	if (item.parseError !== undefined) return item.parseError;
	if (item.decisionCount === 0)
		return `task "${item.slug}" was delivered without a decision; add one decision for every delivered file`;
	if (item.decisionCount > 1)
		return `task "${item.slug}" has more than one decision; one decision per delivered task`;
	const decision = item.decision;
	if (decision === undefined) return undefined;
	const value = decision.decision;
	if (item.text === undefined) {
		if (value !== "cancel")
			return `decision for "${item.slug}" names no delivered task file; remove it`;
		if (item.before === undefined)
			return `cancel decision for "${item.slug}" names no live task file`;
		return notChangeable(item.slug, item.before, check.state);
	}
	if (value === "cancel")
		return `task "${item.slug}" was delivered with decision cancel; cancel takes no task file`;
	if (liveTexts.has(item.slug)) {
		if (item.before === undefined)
			return `task "${item.slug}" is unreadable and cannot be changed`;
		const blocked = notChangeable(item.slug, item.before, check.state);
		if (blocked !== undefined) return blocked;
		if (value === "add")
			return `existing task "${item.slug}" has decision add; use first, change, hold or release`;
		return undefined;
	}
	if (check.state.tasks[item.slug] !== undefined)
		return `new task "${item.slug}" reuses a slug that already names a task; a new task needs a fresh slug`;
	if (item.task?.type === CICD_REPAIR_TYPE)
		return `new task "${item.slug}" may not use the kernel-owned type ${CICD_REPAIR_TYPE}`;
	if (item.task?.source !== `tech-lead: ${check.iteration}`)
		return `new task "${item.slug}" must carry source "tech-lead: ${check.iteration}"`;
	if (value !== "add")
		return `new task "${item.slug}" has decision "${value}"; a new task takes add`;
	return undefined;
}

/** Expand accepted task text in memory, returning any design findings. */
export async function expandItem(env: StepEnv, item: Item): Promise<string[]> {
	if (item.task === undefined || item.text === undefined) return [];
	const before = item.before;
	const changed =
		before === undefined ||
		JSON.stringify(before.design ?? []) !==
			JSON.stringify(item.task.design ?? []) ||
		(before.revision ?? 0) !== (item.task.revision ?? 0);
	if (!changed) return [];
	if (!item.task.design?.length && !hasDesignHeading(item.task.body)) return [];
	let designText = "";
	if (item.task.design?.length) {
		const plan = designPlanFor(env.store.goalDir, item.task);
		const planText = await env.store.plans.read(plan.scope);
		const resolved = resolveDesign(item.task, planText, plan.rel);
		if (!resolved.ok) return resolved.findings;
		designText = resolved.text;
	}
	const carried = carryDesign(item.task.body, designText);
	if (!carried.ok)
		return [`task "${item.slug}" design refresh skipped: ${carried.reason}`];
	if (carried.text !== item.task.body)
		item.text = replaceTaskBody(item.text, carried.text);
	return [];
}
