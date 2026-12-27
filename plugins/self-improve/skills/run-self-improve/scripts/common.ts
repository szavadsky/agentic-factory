#!/usr/bin/env bun
import { spawnSync } from "node:child_process";

export interface RunResult {
	code: number;
	stdout: string;
	stderr: string;
}

export interface RunOptions {
	cwd?: string;
	timeout?: number;
	env?: Record<string, string | undefined>;
}

/** Runs a command synchronously and normalizes spawn failures to exit 127. */
export function run(
	command: string,
	args: readonly string[],
	options: RunOptions = {},
): RunResult {
	const result = spawnSync(command, [...args], {
		cwd: options.cwd,
		timeout: options.timeout,
		env: options.env ?? process.env,
		encoding: "utf8",
	});
	if (result.error) {
		return {
			code: 127,
			stdout: result.stdout ?? "",
			stderr: `${result.stderr ?? ""}${result.error.message}\n`,
		};
	}
	return {
		code: result.status ?? 1,
		stdout: result.stdout ?? "",
		stderr: result.stderr ?? "",
	};
}

export function git(
	repo: string,
	args: readonly string[],
	options: RunOptions = {},
): RunResult {
	return run("git", ["-C", repo, ...args], options);
}

export function ok(result: RunResult): boolean {
	return result.code === 0;
}

export function log(tag: string, message: string): void {
	console.log(`${new Date().toISOString()} [${tag}] ${message}`);
}

export function env(name: string): string | undefined {
	const value = process.env[name]?.trim();
	return value ? value : undefined;
}

export function requireEnv(name: string): string {
	const value = env(name);
	if (value === undefined) {
		console.error(`${name} is required`);
		process.exit(2);
	}
	return value;
}

export function numberEnv(name: string, fallback: number): number {
	const raw = env(name);
	if (raw === undefined) return fallback;
	const value = Number(raw);
	if (!Number.isFinite(value) || value <= 0) {
		console.error(`${name} must be a positive number`);
		process.exit(2);
	}
	return value;
}

export function wantsHelp(): boolean {
	return process.argv.includes("--help") || process.argv.includes("-h");
}

export function sleepMs(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Last non-empty line of combined stderr/stdout, for concise logs. */
export function lastLine(result: RunResult): string {
	const lines = `${result.stderr}\n${result.stdout}`
		.split("\n")
		.map((line) => line.trim())
		.filter(Boolean);
	return lines[lines.length - 1] ?? "";
}
