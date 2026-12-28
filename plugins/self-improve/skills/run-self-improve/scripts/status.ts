#!/usr/bin/env bun
import fs from "node:fs";
import path from "node:path";
import { env, git, log, ok, requireEnv, wantsHelp } from "./common.ts";

const HELP = `Print one concise snapshot of a dogfooding goal and its W branch.

Environment:
  FACTORY_STATUS_REPO          repository root (required)
  FACTORY_STATUS_GOAL          goal name (required)
  FACTORY_STATUS_BRANCH        W branch name (default: current branch of repo)
  FACTORY_STATUS_ARTIFACT_ROOT goal artifact directory (default: <repo>/.factory/artifacts/<goal>)
  FACTORY_STATUS_RECORDS       records directory for the goal (optional)
  FACTORY_STATUS_PID_FILE      factory pid file to report (optional)
  FACTORY_STATUS_REMOTE        remote name (default: origin)
  FACTORY_STATUS_UPSTREAM      upstream branch name (default: main)
`;

export interface StatusDocument {
	status?: string;
	iteration?: number;
	stop?: { reason?: string };
	architect?: { decision?: string };
	summary?: { text?: string };
	tasks?: Record<string, unknown[]>;
}

export interface Snapshot {
	repo: string;
	goal: string;
	branch: string;
	remote: string;
	upstream: string;
	artifactRoot: string;
	records?: string;
	checkout: string;
	statusFiles: number;
	wHeadFull: string;
	originWFull: string;
	checkoutHeadFull: string;
	pidFile?: string;
	pid?: number;
	alive?: boolean;
	status: StatusDocument;
	taskCounts: Record<string, number>;
	planLines?: number;
	taskFiles: number;
	runLog?: string;
	runLogMtimeMs?: number;
	runLogLines: string[];
	latestRecords: string[];
	originMainFull?: string;
	mainInW?: boolean;
}

function short(full: string | undefined): string {
	return full === undefined || full === "" ? "?" : full.slice(0, 9);
}

function revParse(repo: string, ref: string): string {
	const result = git(repo, ["rev-parse", ref]);
	return ok(result) ? result.stdout.trim() : "";
}

function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

function newestLog(dir: string): string | undefined {
	try {
		return fs
			.readdirSync(dir, { withFileTypes: true })
			.filter(
				(entry) =>
					entry.isFile() &&
					entry.name.startsWith("run-") &&
					entry.name.endsWith(".log"),
			)
			.map((entry) => {
				const full = path.join(dir, entry.name);
				return { full, mtime: fs.statSync(full).mtimeMs };
			})
			.sort((a, b) => b.mtime - a.mtime || b.full.localeCompare(a.full))[0]
			?.full;
	} catch {
		return undefined;
	}
}

function readStatus(file: string): StatusDocument {
	try {
		return JSON.parse(fs.readFileSync(file, "utf8")) as StatusDocument;
	} catch {
		return {};
	}
}

function lineCount(file: string): number {
	try {
		const text = fs.readFileSync(file, "utf8");
		return text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
	} catch {
		return 0;
	}
}

function taskFileCount(dir: string): number {
	try {
		return fs.readdirSync(dir).filter((name) => name.endsWith(".md")).length;
	} catch {
		return 0;
	}
}

/** Read only the tail of a potentially large run log. */
function readTail(file: string, maxBytes = 65536): string {
	try {
		const size = fs.statSync(file).size;
		const start = Math.max(0, size - maxBytes);
		const fd = fs.openSync(file, "r");
		try {
			const buffer = Buffer.alloc(size - start);
			const read = fs.readSync(fd, buffer, 0, buffer.length, start);
			return buffer.subarray(0, read).toString("utf8");
		} finally {
			fs.closeSync(fd);
		}
	} catch {
		return "";
	}
}

export function collectSnapshot(): Snapshot {
	const repo = path.resolve(requireEnv("FACTORY_STATUS_REPO"));
	const goal = requireEnv("FACTORY_STATUS_GOAL");
	const remote = env("FACTORY_STATUS_REMOTE") ?? "origin";
	const upstream = env("FACTORY_STATUS_UPSTREAM") ?? "main";
	let branch = env("FACTORY_STATUS_BRANCH");
	if (branch === undefined) {
		branch = git(repo, ["branch", "--show-current"]).stdout.trim();
		if (branch === "") branch = "HEAD";
	}
	const artifactRoot =
		env("FACTORY_STATUS_ARTIFACT_ROOT") ??
		path.join(repo, ".factory", "artifacts", goal);
	const records = env("FACTORY_STATUS_RECORDS");
	const checkout =
		git(repo, ["branch", "--show-current"]).stdout.trim() || "HEAD";
	const statusFiles = git(repo, ["status", "--porcelain"]).stdout.trim();
	const dirtyLines = statusFiles === "" ? 0 : statusFiles.split("\n").length;

	const wHeadFull = revParse(repo, `refs/heads/${branch}`);
	const originWFull = revParse(repo, `refs/remotes/${remote}/${branch}`);
	const checkoutHeadFull = revParse(repo, "HEAD");

	let pid: number | undefined;
	let pidAlive: boolean | undefined;
	const pidFile = env("FACTORY_STATUS_PID_FILE");
	if (pidFile !== undefined) {
		try {
			const parsed = Number(fs.readFileSync(pidFile, "utf8").trim());
			if (Number.isInteger(parsed) && parsed > 0) {
				pid = parsed;
				pidAlive = alive(parsed);
			}
		} catch {
			// No current pid file.
		}
	}

	const status = readStatus(path.join(artifactRoot, "status.json"));
	const taskCounts: Record<string, number> = {};
	for (const [key, value] of Object.entries(status.tasks ?? {})) {
		if (Array.isArray(value)) taskCounts[key] = value.length;
	}
	const plan = path.join(artifactRoot, "plan.md");
	const planLines = fs.existsSync(plan) ? lineCount(plan) : undefined;
	const taskFiles = taskFileCount(path.join(artifactRoot, "tasks"));

	let runLog: string | undefined;
	let runLogMtimeMs: number | undefined;
	const runLogLines: string[] = [];
	if (records !== undefined) {
		runLog = newestLog(path.join(records, "logs"));
		if (runLog !== undefined) {
			try {
				runLogMtimeMs = fs.statSync(runLog).mtimeMs;
			} catch {
				// The log may be swept while read.
			}
			runLogLines.push(
				...readTail(runLog)
					.split("\n")
					.filter((line) => line.trim() !== "" && !line.includes("heartbeat")),
			);
		}
	}

	const latestRecords: string[] = [];
	if (records !== undefined) {
		try {
			latestRecords.push(
				...fs
					.readdirSync(records)
					.filter((name) => /^\d+-i/.test(name))
					.sort()
					.reverse()
					.slice(0, 5),
			);
		} catch {
			// No records yet.
		}
	}

	const originMainFull = revParse(repo, `refs/remotes/${remote}/${upstream}`);
	let mainInW: boolean | undefined;
	if (originMainFull !== "") {
		const ancestry = git(repo, [
			"merge-base",
			"--is-ancestor",
			originMainFull,
			`refs/heads/${branch}`,
		]);
		mainInW = ok(ancestry);
	}

	return {
		repo,
		goal,
		branch,
		remote,
		upstream,
		artifactRoot,
		records,
		checkout,
		statusFiles: dirtyLines,
		wHeadFull,
		originWFull,
		checkoutHeadFull,
		pidFile,
		pid,
		alive: pidAlive,
		status,
		taskCounts,
		planLines,
		taskFiles,
		runLog,
		runLogMtimeMs,
		runLogLines,
		latestRecords,
		originMainFull: originMainFull === "" ? undefined : originMainFull,
		mainInW,
	};
}

export function snapshotLines(snapshot: Snapshot): string[] {
	const lines: string[] = [];
	lines.push(`${new Date().toISOString()} [status]`);
	lines.push(
		`W=${snapshot.branch} W_head=${short(snapshot.wHeadFull)} ` +
			`origin_W=${short(snapshot.originWFull)} ` +
			`checkout=${snapshot.checkout} ` +
			`checkout_head=${short(snapshot.checkoutHeadFull)} ` +
			`status_files=${snapshot.statusFiles}`,
	);
	if (snapshot.pid !== undefined) {
		lines.push(
			`factory_pid=${snapshot.pid} alive=${snapshot.alive ? "yes" : "no"}`,
		);
	}
	const counts = Object.entries(snapshot.taskCounts)
		.map(([key, value]) => `${key}=${value}`)
		.join(" ");
	lines.push(
		`goal=${snapshot.status.status ?? "?"} iter=${snapshot.status.iteration ?? "?"} ` +
			`${counts} stop=${snapshot.status.stop?.reason ?? "none"} ` +
			`architect=${snapshot.status.architect?.decision ?? "none"}`,
	);
	if (snapshot.status.summary?.text !== undefined) {
		lines.push(`${snapshot.status.summary.text.slice(0, 300)}`);
	}
	lines.push(
		snapshot.planLines === undefined
			? `plan=absent; tasks=${snapshot.taskFiles}`
			: `plan=${snapshot.planLines} lines; tasks=${snapshot.taskFiles}`,
	);
	if (snapshot.records !== undefined) {
		if (snapshot.runLog !== undefined) {
			lines.push(`run_log=${snapshot.runLog}`);
			for (const line of snapshot.runLogLines.slice(-12)) {
				lines.push(line);
			}
		}
		if (snapshot.latestRecords.length > 0) {
			lines.push(`latest_records=${snapshot.latestRecords.join(" ")}`);
		}
	}
	if (snapshot.originMainFull !== undefined) {
		lines.push(
			`origin_main=${short(snapshot.originMainFull)} ` +
				`main_in_W=${snapshot.mainInW ? "yes" : "no"}`,
		);
	}
	return lines;
}

function main(): void {
	if (wantsHelp()) {
		console.log(HELP);
		return;
	}
	for (const line of snapshotLines(collectSnapshot())) {
		console.log(line);
	}
}

if (import.meta.main) {
	try {
		main();
	} catch (err: unknown) {
		console.error(err);
		log("status", "failed");
		process.exit(1);
	}
}
