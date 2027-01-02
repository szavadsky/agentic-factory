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
  FACTORY_MAIN_SYNC_AUTO_MERGE auto-integrate clean content merges (default: 1; 0 disables)
  FACTORY_MAIN_SYNC_CHECKOUT   worktree checked out on <branch> to reset after a merge (default: none; ref-only merges when unset or not clean)

Outputs: MAIN_ADVANCED / MAIN_INTEGRATED for upstream drift (MAIN_INTEGRATED also reports topology-only ancestry recording), TROUBLE / CLEAR for fetch failures, MAIN_CONFLICT TROUBLE tickets merges needing agentic resolution. Attach the operator notification regex to MAIN_ADVANCED|MAIN_INTEGRATED|TROUBLE.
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

function contentMerge(
	repo: string,
	branch: string,
	remote: string,
	upstream: string,
	head: string,
	main: string,
	checkout: string | undefined,
):
	| { kind: "merged"; newHead: string }
	| { kind: "detached"; newHead: string }
	| { kind: "conflict"; files: string[] }
	| { kind: "fatal"; error: string }
	| { kind: "retry" } {
	const merged = git(repo, ["merge-tree", "--write-tree", "--name-only", head, main]);
	if (merged.code === 1) {
		const files: string[] = [];
		for (const line of merged.stdout.split("\n").slice(1)) {
			const trimmed = line.trim();
			if (trimmed === "") continue;
			if (
				trimmed.startsWith("Auto-merging") ||
				trimmed.startsWith("CONFLICT")
			)
				break;
			files.push(trimmed);
		}
		return { kind: "conflict", files };
	}
	if (!ok(merged)) {
		return { kind: "fatal", error: lastLine(merged) };
	}
	const tree = merged.stdout.trim().split("\n")[0] ?? "";
	if (tree === "") {
		return { kind: "fatal", error: lastLine(merged) };
	}
	const committed = git(repo, [
		"commit-tree",
		tree,
		"-p",
		head,
		"-p",
		main,
		"-m",
		`Merge remote-tracking branch '${remote}/${upstream}' into ${branch}`,
	]);
	if (!ok(committed)) {
		return { kind: "fatal", error: lastLine(committed) };
	}
	const newHead = committed.stdout.trim();
	const updated = git(repo, ["update-ref", `refs/heads/${branch}`, newHead, head]);
	if (!ok(updated)) {
		return { kind: "retry" };
	}
	if (checkout === undefined) {
		return { kind: "detached", newHead };
	}
	const status = git(checkout, ["status", "--porcelain"]);
	if (!ok(status) || status.stdout.trim() !== "") {
		return { kind: "detached", newHead };
	}
	const currentHead = git(checkout, ["rev-parse", "HEAD"]);
	if (!ok(currentHead) || currentHead.stdout.trim() !== newHead) {
		return { kind: "detached", newHead };
	}
	let reset = git(checkout, ["reset", "--hard", newHead]);
	if (!ok(reset)) {
		reset = git(checkout, ["reset", "--hard", newHead]);
	}
	if (!ok(reset)) {
		return {
			kind: "fatal",
			error: `ref moved to ${newHead} but checkout reset failed: ${lastLine(reset)}`,
		};
	}
	return { kind: "merged", newHead };
}

function forwardCheckout(
	repo: string,
	branch: string,
	remote: string,
	head: string,
): boolean {
	const remoteResult = git(repo, [
		"rev-parse",
		`refs/remotes/${remote}/${branch}`,
	]);
	if (!ok(remoteResult)) return false;
	const remoteHead = remoteResult.stdout.trim();
	if (remoteHead === "" || remoteHead === head) return false;
	const ancestor = git(repo, ["merge-base", "--is-ancestor", head, remoteHead]);
	if (!ok(ancestor)) return false;

	const list = git(repo, ["worktree", "list", "--porcelain"]);
	if (!ok(list)) return false;
	let worktreePath: string | undefined;
	let currentPath: string | undefined;
	for (const line of list.stdout.split("\n")) {
		if (line === "") {
			currentPath = undefined;
			continue;
		}
		if (line.startsWith("worktree ")) {
			currentPath = line.slice("worktree ".length).trim();
		} else if (
			line === `branch refs/heads/${branch}` &&
			currentPath !== undefined
		) {
			worktreePath = currentPath;
			break;
		}
	}
	if (worktreePath === undefined) return false;

	const status = git(worktreePath, ["status", "--porcelain"]);
	if (!ok(status) || status.stdout.trim() !== "") return false;
	const currentHead = git(worktreePath, ["rev-parse", "HEAD"]);
	if (!ok(currentHead) || currentHead.stdout.trim() !== head) return false;

	const merged = git(worktreePath, ["merge", "--ff-only", remoteHead]);
	if (!ok(merged)) {
		log(
			"main-sync",
			`TROUBLE ff-forward of ${branch} checkout at ${worktreePath} failed: ${lastLine(merged)}`,
		);
		return false;
	}
	log(
		"main-sync",
		`forwarded ${branch} checkout at ${worktreePath} to ${remoteHead}`,
	);
	return true;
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
	const autoMerge = flagEnv("FACTORY_MAIN_SYNC_AUTO_MERGE", true);
	const checkout = env("FACTORY_MAIN_SYNC_CHECKOUT")?.trim() || undefined;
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
	let mergeKey = "";
	let fetchFailed = false;
	while (true) {
		const fetched = git(
			repo,
			[
				"fetch",
				"--quiet",
				remote,
				`refs/heads/${upstream}:refs/remotes/${remote}/${upstream}`,
				...(branch !== upstream
					? [
							`refs/heads/${branch}:refs/remotes/${remote}/${branch}`,
						]
					: []),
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
		if (
			branch !== upstream &&
			forwardCheckout(repo, branch, remote, head)
		) {
			await sleepMs(interval * 1000);
			continue;
		}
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
			if (autoMerge && key !== mergeKey) {
				const result = contentMerge(
					repo,
					branch,
					remote,
					upstream,
					head,
					main,
					checkout,
				);
				if (result.kind === "detached") {
					log(
						"main-sync",
						`MAIN_INTEGRATED ${main}: content merge ${result.newHead} recorded in ${branch} (ref only; checkout not reset)`,
					);
					lastAlert = "";
					topologyKey = "";
					mergeKey = "";
					await sleepMs(interval * 1000);
					continue;
				} else if (result.kind === "merged") {
					log(
						"main-sync",
						`MAIN_INTEGRATED ${main}: content merge ${result.newHead} recorded in ${branch}`,
					);
					lastAlert = "";
					topologyKey = "";
					mergeKey = "";
					await sleepMs(interval * 1000);
					continue;
				} else if (result.kind === "conflict") {
					mergeKey = key;
					log(
						"main-sync",
						`TROUBLE MAIN_CONFLICT ${main} into ${branch}: needs agentic resolution (${result.files.length} files: ${result.files.join(", ")})`,
					);
				} else if (result.kind === "fatal") {
					mergeKey = key;
					log("main-sync", `TROUBLE main merge failed: ${result.error}`);
				}
				// retry: leave mergeKey unset so the next poll retries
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
