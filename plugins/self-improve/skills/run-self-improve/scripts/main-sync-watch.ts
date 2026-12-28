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

const HELP = `Watch upstream main and report when W is missing commits from it.

Environment:
  FACTORY_MAIN_SYNC_W         repository or worktree containing branch W (required)
  FACTORY_MAIN_SYNC_BRANCH    W branch name (default: current branch in W)
  FACTORY_MAIN_SYNC_REMOTE    remote name (default: origin)
  FACTORY_MAIN_SYNC_UPSTREAM  upstream branch (default: main)
  FACTORY_MAIN_SYNC_INTERVAL  poll interval in seconds (default: 60)

Outputs: MAIN_ADVANCED / MAIN_INTEGRATED for upstream drift, TROUBLE / CLEAR for fetch failures. Attach the operator notification regex to MAIN_ADVANCED|TROUBLE.
`;

async function main(): Promise<void> {
	if (wantsHelp()) {
		console.log(HELP);
		return;
	}
	const repo = path.resolve(requireEnv("FACTORY_MAIN_SYNC_W"));
	const remote = env("FACTORY_MAIN_SYNC_REMOTE") ?? "origin";
	const upstream = env("FACTORY_MAIN_SYNC_UPSTREAM") ?? "main";
	const interval = numberEnv("FACTORY_MAIN_SYNC_INTERVAL", 60);
	let branch = env("FACTORY_MAIN_SYNC_BRANCH");
	if (branch === undefined) {
		const current = git(repo, ["rev-parse", "--abbrev-ref", "HEAD"]);
		branch = current.stdout.trim();
		if (!ok(current) || branch === "" || branch === "HEAD") {
			console.error("FACTORY_MAIN_SYNC_BRANCH is required when W is detached");
			process.exit(2);
		}
	}

	log(
		"main-sync",
		`watching ${remote}/${upstream} for integration into ${repo} refs/heads/${branch}`,
	);
	let lastAlert = "";
	let fetchFailed = false;
	while (true) {
		const fetched = git(
			repo,
			[
				"fetch",
				"--quiet",
				remote,
				`refs/heads/${upstream}:refs/remotes/${remote}/${upstream}`,
			],
			{ timeout: 30000 },
		);
		if (!ok(fetched)) {
			if (!fetchFailed) {
				log("main-sync", `TROUBLE main fetch failed: ${lastLine(fetched)}`);
				fetchFailed = true;
			}
			await sleepMs(interval * 1000);
			continue;
		}
		if (fetchFailed) {
			log("main-sync", "CLEAR main fetch recovered");
			fetchFailed = false;
		}

		const headResult = git(repo, ["rev-parse", `refs/heads/${branch}`]);
		const mainResult = git(repo, [
			"rev-parse",
			`refs/remotes/${remote}/${upstream}`,
		]);
		if (!ok(headResult) || !ok(mainResult)) {
			await sleepMs(interval * 1000);
			continue;
		}
		const head = headResult.stdout.trim();
		const main = mainResult.stdout.trim();
		const ancestor = git(repo, ["merge-base", "--is-ancestor", main, head]);
		if (ok(ancestor)) {
			if (lastAlert !== "") {
				log("main-sync", `MAIN_INTEGRATED ${main}: is in ${branch}`);
				lastAlert = "";
			}
		} else if (ancestor.code === 1 && main !== lastAlert) {
			const behind = git(repo, ["rev-list", "--count", `${head}..${main}`]);
			const missing = ok(behind) ? behind.stdout.trim() : "?";
			log(
				"main-sync",
				`MAIN_ADVANCED ${main}: not in ${branch} (${missing} commits missing); integrate into W`,
			);
			lastAlert = main;
		}
		await sleepMs(interval * 1000);
	}
}

main().catch((err: unknown) => {
	console.error(err);
	process.exit(1);
});
