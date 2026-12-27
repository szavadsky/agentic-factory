#!/usr/bin/env bun
import fs from "node:fs";
import path from "node:path";
import { log, numberEnv, requireEnv, sleepMs, wantsHelp } from "./common.ts";

const HELP = `Follow the newest factory run log in a records logs directory.

Environment:
  FACTORY_RUN_LOGS             directory holding run-*.log files (required)
  FACTORY_RUN_WATCH_INTERVAL   poll interval in seconds (default: 2)
`;

function newestLog(dir: string): string | undefined {
	try {
		const entries = fs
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
			.sort((a, b) => b.mtime - a.mtime || b.full.localeCompare(a.full));
		return entries[0]?.full;
	} catch {
		return undefined;
	}
}

async function main(): Promise<void> {
	if (wantsHelp()) {
		console.log(HELP);
		return;
	}
	const logsDir = path.resolve(requireEnv("FACTORY_RUN_LOGS"));
	const interval = numberEnv("FACTORY_RUN_WATCH_INTERVAL", 2);
	log("run-watch", `watching newest run-*.log in ${logsDir}`);

	const initialNewest = newestLog(logsDir);
	let current = "";
	let offset = 0;
	while (true) {
		const newest = newestLog(logsDir);
		if (newest !== undefined && newest !== current) {
			current = newest;
			if (newest === initialNewest) {
				offset = fs.statSync(newest).size;
				log("run-watch", `following ${newest} from end`);
			} else {
				offset = 0;
				log("run-watch", `following new ${newest} from start`);
			}
		}
		if (current !== "") {
			try {
				const size = fs.statSync(current).size;
				if (size < offset) offset = 0;
				if (size > offset) {
					const fd = fs.openSync(current, "r");
					try {
						const buffer = Buffer.alloc(size - offset);
						const read = fs.readSync(fd, buffer, 0, buffer.length, offset);
						if (read > 0) {
							offset += read;
							process.stdout.write(buffer.subarray(0, read));
						}
					} finally {
						fs.closeSync(fd);
					}
				}
			} catch {
				// The log may be swept between directory and file reads.
			}
		}
		await sleepMs(interval * 1000);
	}
}

main().catch((err: unknown) => {
	console.error(err);
	process.exit(1);
});
