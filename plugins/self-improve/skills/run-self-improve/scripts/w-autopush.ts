#!/usr/bin/env bun
import path from "node:path";
import {
	env,
	git,
	lastLine,
	log,
	numberEnv,
	ok,
	requireEnv,
	sleepMs,
	wantsHelp,
} from "./common.ts";

const HELP = `Push W to its remote whenever the local W branch advances.

Environment:
  FACTORY_AUTOPUSH_W         repository or worktree containing branch W (required)
  FACTORY_AUTOPUSH_BRANCH    W branch name (default: current branch in W)
  FACTORY_AUTOPUSH_REMOTE    remote name (default: origin)
  FACTORY_AUTOPUSH_INTERVAL  poll interval in seconds (default: 2)
`;

async function main(): Promise<void> {
	if (wantsHelp()) {
		console.log(HELP);
		return;
	}
	const repo = path.resolve(requireEnv("FACTORY_AUTOPUSH_W"));
	const remote = env("FACTORY_AUTOPUSH_REMOTE") ?? "origin";
	const interval = numberEnv("FACTORY_AUTOPUSH_INTERVAL", 2);
	let branch = env("FACTORY_AUTOPUSH_BRANCH");
	if (branch === undefined) {
		const current = git(repo, ["rev-parse", "--abbrev-ref", "HEAD"]);
		branch = current.stdout.trim();
		if (!ok(current) || branch === "" || branch === "HEAD") {
			console.error("FACTORY_AUTOPUSH_BRANCH is required when W is detached");
			process.exit(2);
		}
	}
	process.env.GIT_TERMINAL_PROMPT = "0";

	let lastPushed: string | undefined;
	const tracked = git(repo, [
		"rev-parse",
		"--verify",
		`refs/remotes/${remote}/${branch}`,
	]);
	if (ok(tracked)) lastPushed = tracked.stdout.trim();
	if (lastPushed === undefined) {
		const listed = git(repo, ["ls-remote", "--heads", remote, branch], {
			timeout: 30000,
		});
		if (ok(listed) && listed.stdout.trim() !== "") {
			lastPushed = listed.stdout.trim().split(/\s+/)[0];
		}
	}

	log(
		"autopush",
		`watching ${repo} refs/heads/${branch} -> ${remote}/${branch}`,
	);
	let failures = 0;
	while (true) {
		const headResult = git(repo, ["rev-parse", `refs/heads/${branch}`]);
		if (!ok(headResult)) {
			await sleepMs(interval * 1000);
			continue;
		}
		const head = headResult.stdout.trim();
		if (head !== lastPushed) {
			log("autopush", `push start ${head} (remote ${lastPushed ?? "unknown"})`);
			const pushed = git(repo, ["push", remote, branch]);
			if (ok(pushed)) {
				log(
					"autopush",
					failures > 0 ? `CLEAR push ok ${head}` : `push ok ${head}`,
				);
				lastPushed = head;
				failures = 0;
			} else {
				failures += 1;
				const wait = Math.min(60, failures * 10);
				log(
					"autopush",
					`TROUBLE push failed for ${head} (retry ${wait}s): ${lastLine(pushed)}`,
				);
				await sleepMs(wait * 1000);
				continue;
			}
		}
		await sleepMs(interval * 1000);
	}
}

main().catch((err: unknown) => {
	console.error(err);
	process.exit(1);
});
