#!/usr/bin/env bun
import fs from "node:fs";
import path from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import { env, git, log, requireEnv, sleepMs, wantsHelp } from "./common.ts";

const HELP = `Launch bounded factory iterations from the current goal checkout W.

Every iteration runs the factory entrypoint and run config in W against the
target repository, so the next iteration starts from the commits W just
gained. The loop relaunches on exit 3 (iteration-limit or promote barrier), stops on
architect done, and stops for inspection on any other exit. A promote stop
relaunches from current W so the new W code is exercised; pushing W to main
(or pinning a build) is a separate CI task and never this loop's job or a
precondition.
Planned restart at any time: create the STOP file (default <repo>/.factory/artifacts/<goal>/STOP) while a launch runs; the kernel drains gracefully (exit 3, no new launches) and this loop does not relaunch while STOP is present. Remove STOP and rerun this loop; relaunch is idempotent (state derives from persisted task files and records).

Environment:
  FACTORY_DOGFOOD_W           W worktree path (required)
  FACTORY_DOGFOOD_REPO        target repository root (required)
  FACTORY_DOGFOOD_GOAL        goal name (default: basename of W)
  FACTORY_DOGFOOD_RUN_CONFIG  run config path (default: <W>/bootstrap/run/self.yaml)
  FACTORY_DOGFOOD_STATUS      status.json path (default: <repo>/.factory/artifacts/<goal>/status.json)
  FACTORY_DOGFOOD_STOP_FILE   stop file path (default: <repo>/.factory/artifacts/<goal>/STOP)
  FACTORY_DOGFOOD_INITIAL_PID wait for this pid to exit before the first launch
`;

interface StatusFile {
	status?: string;
	stop?: { reason?: string };
	architect?: { decision?: string };
}

function readStatus(file: string): StatusFile {
	try {
		return JSON.parse(fs.readFileSync(file, "utf8")) as StatusFile;
	} catch {
		return {};
	}
}

function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

function cleanEnv(): Record<string, string | undefined> {
	const next: Record<string, string | undefined> = { ...process.env };
	delete next.BUN_OPTIONS;
	delete next.NODE_OPTIONS;
	delete next.OMPCODE;
	delete next.OMP_BASH_SESSION;
	for (const key of Object.keys(next)) {
		if (key.startsWith("PI_")) delete next[key];
	}
	return next;
}

let currentChild: ChildProcess | undefined;
let stopping: NodeJS.Signals | undefined;
for (const signal of ["SIGINT", "SIGTERM"] as const) {
	process.on(signal, () => {
		stopping = signal;
		currentChild?.kill(signal);
	});
}

function launchFactory(
	args: readonly string[],
	cwd: string,
	childEnv: Record<string, string | undefined>,
): Promise<number> {
	return new Promise((resolve) => {
		const child = spawn(process.execPath, [...args], {
			cwd,
			env: childEnv,
			stdio: "inherit",
		});
		currentChild = child;
		let settled = false;
		const finish = (code: number) => {
			if (settled) return;
			settled = true;
			currentChild = undefined;
			resolve(code);
		};
		child.on("error", () => finish(127));
		child.on("exit", (code, signal) => {
			const derived =
				signal === "SIGINT" ? 130 : signal === "SIGTERM" ? 143 : 1;
			finish(code ?? derived);
		});
	});
}

async function main(): Promise<number> {
	if (wantsHelp()) {
		console.log(HELP);
		return 0;
	}
	const w = path.resolve(requireEnv("FACTORY_DOGFOOD_W"));
	const repo = path.resolve(requireEnv("FACTORY_DOGFOOD_REPO"));
	const goal = env("FACTORY_DOGFOOD_GOAL") ?? path.basename(w);
	const runConfig =
		env("FACTORY_DOGFOOD_RUN_CONFIG") ??
		path.join(w, "bootstrap", "run", "self.yaml");
	const statusPath =
		env("FACTORY_DOGFOOD_STATUS") ??
		path.join(repo, ".factory", "artifacts", goal, "status.json");
	const stopFile =
		env("FACTORY_DOGFOOD_STOP_FILE") ??
		path.join(repo, ".factory", "artifacts", goal, "STOP");
	const entry = path.join(
		w,
		"plugins",
		"software-factory",
		"bin",
		"factory.ts",
	);
	const initialPid = Number(env("FACTORY_DOGFOOD_INITIAL_PID") ?? "");
	if (Number.isInteger(initialPid) && initialPid > 0 && alive(initialPid)) {
		log(
			"dogfood-loop",
			`waiting for current factory pid ${initialPid} to exit`,
		);
		while (alive(initialPid)) await sleepMs(5000);
	}

	while (true) {
		if (stopping !== undefined) return stopping === "SIGINT" ? 130 : 143;
		if (fs.existsSync(stopFile)) {
			log("dogfood-loop", `STOP file present at ${stopFile}; not relaunching`);
			return 0;
		}
		if (!fs.existsSync(entry)) {
			log(
				"dogfood-loop",
				`TROUBLE missing factory entrypoint in ${w}; stopping`,
			);
			return 1;
		}
		const head =
			git(w, ["rev-parse", "--short", "HEAD"]).stdout.trim() || "unknown";
		log("dogfood-loop", `launching factory from W=${w} head=${head}`);
		const code = await launchFactory(
			[
				"run",
				path.join("plugins", "software-factory", "bin", "factory.ts"),
				"run",
				"--repo",
				repo,
				"--goal",
				goal,
				"--run-config",
				runConfig,
				"--iterations",
				"1",
				"--on-infra",
				"wait-and-retry",
			],
			w,
			cleanEnv(),
		);
		if (stopping !== undefined) return stopping === "SIGINT" ? 130 : 143;

		const status = readStatus(statusPath);
		const state = status.status ?? "unknown";
		const reason = status.stop?.reason ?? "unknown";
		const decision = status.architect?.decision ?? "unknown";
		log(
			"dogfood-loop",
			`EXIT rc=${code} goal_status=${state} stop=${reason} architect=${decision}`,
		);
		if (state === "done" || reason === "done") {
			log(
				"dogfood-loop",
				"DONE architect declared done; stopping relaunch loop",
			);
			return 0;
		}
		if (code === 3 && reason === "iteration-limit") {
			log(
				"dogfood-loop",
				"iteration limit reached; relaunching from current W",
			);
			await sleepMs(5000);
			continue;
		}
		if (code === 3 && reason === "promote") {
			log(
				"dogfood-loop",
				"promote barrier reached; relaunching from current W (pushing main is a separate CI task)",
			);
			await sleepMs(5000);
			continue;
		}
		if (reason === "stop-file") {
			log(
				"dogfood-loop",
				`STOP drained launch rc=${code}; not relaunching while STOP present at ${stopFile}`,
			);
			return 3;
		}
		log(
			"dogfood-loop",
			`TROUBLE factory stopped rc=${code} without iteration-limit or promote (goal_status=${state} stop=${reason}); not auto-relaunching`,
		);
		return code === 0 ? 0 : code;
	}
}

main()
	.then((code) => process.exit(code))
	.catch((err: unknown) => {
		console.error(err);
		process.exit(1);
	});
