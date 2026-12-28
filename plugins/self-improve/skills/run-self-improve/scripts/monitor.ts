#!/usr/bin/env bun
import { env, numberEnv, sleepMs, wantsHelp } from "./common.ts";
import { collectSnapshot, type Snapshot } from "./status.ts";

const HELP = `Watch a dogfooding goal and emit REPORT, TROUBLE, CLEAR and DONE lines.

Status environment: the same FACTORY_STATUS_* variables as status.ts, including
FACTORY_STATUS_PID_FILE so a dead factory process is detected.

Monitor environment:
  FACTORY_MONITOR_INTERVAL            poll seconds (default: 60)
  FACTORY_MONITOR_REPORT_SECONDS      report cadence seconds (default: 300; use 1200 once dispatch is steady)
  FACTORY_MONITOR_STALE_SECONDS       max run-log silence while active (default: 300)
  FACTORY_MONITOR_TROUBLE_POLLS       consecutive polls before TROUBLE (default: 1)
  FACTORY_MONITOR_STARTUP_GRACE_SECONDS  ignore missing pid/status/log at startup (default: 120)

Attach the operator notification (e.g. harness service notify regex) to
\`REPORT|TROUBLE|CLEAR|DONE\` lines. When woken, run status.ts for the full snapshot.
`;

interface Issue {
	key: string;
	detail: string;
}

interface MonitorConfig {
	staleSeconds: number;
	troublePolls: number;
	startupGraceSeconds: number;
	startedAtMs: number;
}

function short(hash: string): string {
	return hash === "" ? "?" : hash.slice(0, 9);
}

export function detectIssues(
	snapshot: Snapshot,
	config: MonitorConfig,
): Issue[] {
	const issues: Issue[] = [];
	const elapsedMs = Date.now() - config.startedAtMs;
	const started = elapsedMs >= config.startupGraceSeconds * 1000;
	const goalStatus = snapshot.status.status;
	const stop = snapshot.status.stop?.reason;
	const terminal =
		goalStatus === "done" ||
		goalStatus === "finished" ||
		goalStatus === "completed" ||
		stop === "done";

	if (snapshot.pidFile !== undefined && !terminal) {
		if (snapshot.pid === undefined) {
			if (started) {
				issues.push({
					key: "factory-pid",
					detail: `pid file ${snapshot.pidFile} missing or unreadable`,
				});
			}
		} else if (!snapshot.alive) {
			issues.push({
				key: "factory-dead",
				detail: `factory pid ${snapshot.pid} is not running`,
			});
		}
	}

	if (goalStatus === undefined) {
		if (started) {
			issues.push({
				key: "goal-status",
				detail: "goal status.json missing or unreadable",
			});
		}
	} else if (
		goalStatus === "parked" ||
		goalStatus === "blocked" ||
		goalStatus === "paused"
	) {
		issues.push({
			key: `goal-${goalStatus}`,
			detail: `goal status=${goalStatus}`,
		});
	}
	if (
		stop !== undefined &&
		stop !== "" &&
		!["none", "done", "finished", "completed", "iteration-limit"].includes(stop)
	) {
		issues.push({ key: "goal-stop", detail: `stop=${stop}` });
	}

	const parked = snapshot.taskCounts.parked ?? 0;
	if (parked > 0) {
		issues.push({ key: "tasks-parked", detail: `parked=${parked}` });
	}

	if (goalStatus === "active" && snapshot.pid !== undefined && snapshot.alive) {
		if (snapshot.runLog === undefined) {
			if (started) {
				issues.push({
					key: "run-log",
					detail: "no run log yet",
				});
			}
		} else if (snapshot.runLogMtimeMs !== undefined) {
			const ageSeconds = Math.round(
				(Date.now() - snapshot.runLogMtimeMs) / 1000,
			);
			if (ageSeconds > config.staleSeconds) {
				issues.push({
					key: "stale-run-log",
					detail: `no run-log activity for ${ageSeconds}s (heartbeat expected every 30s)`,
				});
			}
		}
	}

	if (snapshot.wHeadFull !== "" && snapshot.originWFull === "" && started) {
		issues.push({
			key: "w-origin-missing",
			detail: `no ${snapshot.remote}/${snapshot.branch} tracking ref`,
		});
	} else if (
		snapshot.wHeadFull !== "" &&
		snapshot.originWFull !== "" &&
		snapshot.wHeadFull !== snapshot.originWFull
	) {
		issues.push({
			key: "w-unpushed",
			detail: `W=${short(snapshot.wHeadFull)} origin/${snapshot.branch}=${short(snapshot.originWFull)}`,
		});
	}

	const lastTurnEnd = [...snapshot.runLogLines]
		.reverse()
		.find((line) => line.includes("turn end "));
	const turnStop = lastTurnEnd?.match(/\bstop=(\S+)/)?.[1];
	if (turnStop !== undefined && turnStop !== "done") {
		issues.push({
			key: "turn-stop",
			detail: `last turn ended stop=${turnStop}`,
		});
	}

	return issues;
}

function reportLine(snapshot: Snapshot): string {
	const c = snapshot.taskCounts;
	const age =
		snapshot.runLogMtimeMs === undefined
			? "none"
			: `${Math.round((Date.now() - snapshot.runLogMtimeMs) / 1000)}s`;
	return (
		`goal=${snapshot.status.status ?? "?"} iter=${snapshot.status.iteration ?? "?"} ` +
		`open=${c.open ?? 0} merged=${c.merged ?? 0} finished=${c.finished ?? 0} ` +
		`parked=${c.parked ?? 0} superseded=${c.superseded ?? 0} cancelled=${c.cancelled ?? 0} ` +
		`stop=${snapshot.status.stop?.reason ?? "none"} ` +
		`architect=${snapshot.status.architect?.decision ?? "none"} ` +
		`W=${snapshot.branch}@${short(snapshot.wHeadFull)} ` +
		`origin=${short(snapshot.originWFull)} ` +
		`main=${snapshot.originMainFull === undefined ? "?" : short(snapshot.originMainFull)} ` +
		`main_in_W=${snapshot.mainInW === undefined ? "?" : snapshot.mainInW ? "yes" : "no"} ` +
		`plan=${snapshot.planLines === undefined ? "absent" : `${snapshot.planLines} lines`} ` +
		`tasks=${snapshot.taskFiles} ` +
		`latest=${snapshot.latestRecords[0] ?? "none"} ` +
		`pid=${snapshot.pid ?? "none"} alive=${snapshot.alive === undefined ? "?" : snapshot.alive ? "yes" : "no"} ` +
		`log_age=${age}`
	);
}

function emit(tag: string, message: string): void {
	console.log(`${new Date().toISOString()} [monitor] ${tag} ${message}`);
}

async function main(): Promise<void> {
	if (wantsHelp()) {
		console.log(HELP);
		return;
	}
	if (env("FACTORY_STATUS_REPO") === undefined) {
		console.error("FACTORY_STATUS_REPO is required");
		process.exit(2);
	}
	if (env("FACTORY_STATUS_GOAL") === undefined) {
		console.error("FACTORY_STATUS_GOAL is required");
		process.exit(2);
	}

	const pollSeconds = Math.max(1, numberEnv("FACTORY_MONITOR_INTERVAL", 60));
	const reportSeconds = Math.max(
		pollSeconds,
		numberEnv("FACTORY_MONITOR_REPORT_SECONDS", 300),
	);
	const config: MonitorConfig = {
		staleSeconds: numberEnv("FACTORY_MONITOR_STALE_SECONDS", 300),
		troublePolls: Math.max(
			1,
			Math.floor(numberEnv("FACTORY_MONITOR_TROUBLE_POLLS", 1)),
		),
		startupGraceSeconds: numberEnv(
			"FACTORY_MONITOR_STARTUP_GRACE_SECONDS",
			120,
		),
		startedAtMs: Date.now(),
	};

	emit(
		"WATCH",
		`goal=${env("FACTORY_STATUS_GOAL")} branch=${env("FACTORY_STATUS_BRANCH") ?? "(current)"} ` +
			`poll=${pollSeconds}s report=${reportSeconds}s stale=${config.staleSeconds}s`,
	);
	const active = new Map<string, string>();
	const pending = new Map<string, number>();
	let nextReportMs = Date.now();

	while (true) {
		const snapshot = collectSnapshot();
		const issues = detectIssues(snapshot, config);
		const issueByKey = new Map(
			issues.map((issue) => [issue.key, issue.detail]),
		);

		for (const issue of issues) {
			const count = (pending.get(issue.key) ?? 0) + 1;
			pending.set(issue.key, count);
			if (count >= config.troublePolls && !active.has(issue.key)) {
				active.set(issue.key, issue.detail);
				emit("TROUBLE", `${issue.key}: ${issue.detail}`);
			}
		}
		for (const key of [...pending.keys()]) {
			if (!issueByKey.has(key)) pending.delete(key);
		}
		for (const key of [...active.keys()]) {
			if (!issueByKey.has(key)) {
				active.delete(key);
				emit("CLEAR", key);
			}
		}

		const now = Date.now();
		if (now >= nextReportMs) {
			emit("REPORT", reportLine(snapshot));
			nextReportMs = now + reportSeconds * 1000;
		}

		const done =
			snapshot.status.status === "done" ||
			snapshot.status.status === "finished" ||
			snapshot.status.status === "completed" ||
			snapshot.status.stop?.reason === "done";
		if (done) {
			emit(
				"DONE",
				`goal=${snapshot.status.status ?? "?"} stop=${snapshot.status.stop?.reason ?? "none"} W=${snapshot.branch}@${short(snapshot.wHeadFull)}`,
			);
			return;
		}
		await sleepMs(pollSeconds * 1000);
	}
}

if (import.meta.main) {
	main().catch((err: unknown) => {
		console.error(err);
		process.exit(1);
	});
}
