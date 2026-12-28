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
  FACTORY_MAIN_SYNC_AUTO_TOPOLOGY auto-record ancestry-only merges (default: 1; 0 disables)

Outputs: MAIN_ADVANCED / MAIN_INTEGRATED for upstream drift (MAIN_INTEGRATED also reports topology-only ancestry recording), TROUBLE / CLEAR for fetch failures. Attach the operator notification regex to MAIN_ADVANCED|MAIN_INTEGRATED|TROUBLE.
`;

function flagEnv(name: string, fallback: boolean): boolean {
	const value = env(name)?.trim().toLowerCase();
	if (value === undefined || value === "") return fallback;
	return (
		value !== "0" && value !== "false" && value !== "no" && value !== "off"
	);
}

function topologyMerge(
	repo: string,
	branch: string,
	remote: string,
	upstream: string,
	head: string,
	main: string,
): string | undefined {
	const headTree = git(repo, ["rev-parse", `${head}^{tree}`]);
	const merged = git(repo, ["merge-tree", "--write-tree", head, main]);
	if (!ok(headTree) || !ok(merged)) return undefined;
	const tree = merged.stdout.trim().split("\n")[0] ?? "";
	if (tree === "" || tree !== headTree.stdout.trim()) return undefined;

	const committed = git(repo, [
		"commit-tree",
		tree,
		"-p",
		head,
		"-p",
		main,
		"-m",
		`Merge remote-tracking branch '${remote}/${upstream}' into ${branch} (topology only)`,
	]);
	if (!ok(committed)) {
		log(
			"main-sync",
			`TROUBLE topology merge commit failed: ${lastLine(committed)}`,
		);
		return undefined;
	}
	const newHead = committed.stdout.trim();
	const updated = git(repo, [
		"update-ref",
		`refs/heads/${branch}`,
		newHead,
		head,
	]);
	if (!ok(updated)) {
		log(
			"main-sync",
			`TROUBLE topology merge ref update failed: ${lastLine(updated)}`,
		);
		return undefined;
	}
	return newHead;
}

async function main(): Promise<void> {
	if (wantsHelp()) {
		console.log(HELP);
		return;
	}
	const repo = path.resolve(requireEnv("FACTORY_MAIN_SYNC_W"));
	const remote = env("FACTORY_MAIN_SYNC_REMOTE") ?? "origin";
	const upstream = env("FACTORY_MAIN_SYNC_UPSTREAM") ?? "main";
	const interval = numberEnv("FACTORY_MAIN_SYNC_INTERVAL", 60);
	const autoTopology = flagEnv("FACTORY_MAIN_SYNC_AUTO_TOPOLOGY", true);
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
	let topologyKey = "";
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
		} else if (ancestor.code === 1) {
			const key = `${head}:${main}`;
			if (autoTopology && key !== topologyKey) {
				topologyKey = key;
				const newHead = topologyMerge(
					repo,
					branch,
					remote,
					upstream,
					head,
					main,
				);
				if (newHead !== undefined) {
					log(
						"main-sync",
						`MAIN_INTEGRATED ${main}: topology-only merge ${newHead} recorded in ${branch} (tree unchanged)`,
					);
					lastAlert = "";
					topologyKey = "";
					await sleepMs(interval * 1000);
					continue;
				}
			}
			if (main !== lastAlert) {
				const behind = git(repo, ["rev-list", "--count", `${head}..${main}`]);
				const missing = ok(behind) ? behind.stdout.trim() : "?";
				log(
					"main-sync",
					`MAIN_ADVANCED ${main}: not in ${branch} (${missing} commits missing); integrate into W`,
				);
				lastAlert = main;
			}
		}
		await sleepMs(interval * 1000);
	}
}

main().catch((err: unknown) => {
	console.error(err);
	process.exit(1);
});
