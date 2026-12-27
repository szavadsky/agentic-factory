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

interface StatusDocument {
	status?: string;
	iteration?: number;
	stop?: { reason?: string };
	architect?: { decision?: string };
	summary?: { text?: string };
	tasks?: Record<string, unknown[]>;
}

function shortRef(repo: string, ref: string): string {
	const result = git(repo, ["rev-parse", "--short", ref]);
	return ok(result) ? result.stdout.trim() : "?";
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

function main(): void {
	if (wantsHelp()) {
		console.log(HELP);
		return;
	}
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
	console.log(`${new Date().toISOString()} [status]`);
	console.log(
		`W=${branch} W_head=${shortRef(repo, `refs/heads/${branch}`)} ` +
			`origin_W=${shortRef(repo, `refs/remotes/${remote}/${branch}`)} ` +
			`checkout=${checkout} checkout_head=${shortRef(repo, "HEAD")} ` +
			`status_files=${dirtyLines}`,
	);

	const pidFile = env("FACTORY_STATUS_PID_FILE");
	if (pidFile !== undefined) {
		try {
			const pid = Number(fs.readFileSync(pidFile, "utf8").trim());
			if (Number.isInteger(pid) && pid > 0) {
				console.log(`factory_pid=${pid} alive=${alive(pid) ? "yes" : "no"}`);
			}
		} catch {
			// No current pid file.
		}
	}

	const status = readStatus(path.join(artifactRoot, "status.json"));
	const counts = Object.entries(status.tasks ?? {})
		.map(
			([key, value]) => `${key}=${Array.isArray(value) ? value.length : "?"}`,
		)
		.join(" ");
	console.log(
		`goal=${status.status ?? "?"} iter=${status.iteration ?? "?"} ` +
			`${counts} stop=${status.stop?.reason ?? "none"} ` +
			`architect=${status.architect?.decision ?? "none"}`,
	);
	if (status.summary?.text !== undefined) {
		console.log(`${status.summary.text.slice(0, 300)}`);
	}
	const plan = path.join(artifactRoot, "plan.md");
	console.log(
		fs.existsSync(plan)
			? `plan=${lineCount(plan)} lines; tasks=${taskFileCount(path.join(artifactRoot, "tasks"))}`
			: `plan=absent; tasks=${taskFileCount(path.join(artifactRoot, "tasks"))}`,
	);

	if (records !== undefined) {
		const logFile = newestLog(path.join(records, "logs"));
		if (logFile !== undefined) {
			console.log(`run_log=${logFile}`);
			try {
				const lines = fs
					.readFileSync(logFile, "utf8")
					.split("\n")
					.filter((line) => line.trim() !== "" && !line.includes("heartbeat"));
				for (const line of lines.slice(-12)) console.log(line);
			} catch {
				// The log may be swept while read.
			}
		}
		try {
			const recent = fs
				.readdirSync(records)
				.filter((name) => /^\d+-i/.test(name))
				.sort()
				.reverse()
				.slice(0, 5);
			if (recent.length > 0) console.log(`latest_records=${recent.join(" ")}`);
		} catch {
			// No records yet.
		}
	}

	const mainRef = `refs/remotes/${remote}/${upstream}`;
	const main = git(repo, ["rev-parse", mainRef]);
	if (ok(main)) {
		const ancestry = git(repo, [
			"merge-base",
			"--is-ancestor",
			mainRef,
			`refs/heads/${branch}`,
		]);
		console.log(
			`origin_main=${shortRef(repo, mainRef)} main_in_W=${ok(ancestry) ? "yes" : "no"}`,
		);
	}
}

try {
	main();
} catch (err: unknown) {
	console.error(err);
	log("status", "failed");
	process.exit(1);
}
