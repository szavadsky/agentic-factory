/**
 * `bootstrap/dispatch.sh`'s body: run one assignment file through the
 * harness CLI on a free model (LOG D10). Which harness and model to run is
 * machine configuration, never repo code: `$FACTORY_DISPATCH_BIN` names the
 * executable, `$FACTORY_DISPATCH_MODEL` (or the `[model]` argument) the
 * `<provider>/<model>[#effort]` to pass it. The assignment's worktree and
 * branch follow its name: ../<name> on factory-v3-<name>, created from
 * factory-v3 when missing. The event log (JSONL) goes outside git:
 * $FACTORY_BOOTSTRAP_RUNS or ~/.local/share/factory/bootstrap-runs.
 * Follow-up round in the same session (same context, same agent):
 * SESSION=<id> MESSAGE="..." dispatch.sh <assignment>.
 *
 * The assignment template renders through the layered prompt loader, loaded
 * lazily: the running package's shipped prompts under the worktree's
 * `.factory/prompts/` overlay; the rest is node builtins plus local modules.
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { MAX_TIMER_DELAY_MS } from "../../core/clock.js";
import { envOr } from "../../core/env.js";
import { removeFileSync } from "../../core/fs-retry.js";
import { parseJsonLine } from "../../core/json.js";
import { logger } from "../../core/logger.js";
import { hostOs } from "../../core/os/index.js";
import { packageRoot } from "../../core/package-root.js";
import { runSync } from "./promote.js";
import type { DispatchOptions, LogSummary } from "./types.js";

export type { DispatchOptions, LogSummary } from "./types.js";

/** A hard dispatch failure; the entry maps it to this exit code. */
export class DispatchError extends Error {
  constructor(
    message: string,
    public readonly exitCode: number,
  ) {
    super(message);
    this.name = "DispatchError";
  }
}

/** Local timestamp in the shell's `%Y%m%dT%H%M%S` shape. */
export function stampNow(date: Date = new Date()): string {
  const two = (n: number): string => String(n).padStart(2, "0");
  return (
    `${date.getFullYear()}${two(date.getMonth() + 1)}${two(date.getDate())}` +
    `T${two(date.getHours())}${two(date.getMinutes())}${two(date.getSeconds())}`
  );
}

/**
 * One free-tier run at a time: a free model takes the slot lock (LOG D14).
 * Free-tier models carry the `-free` model id, whatever provider prefix or
 * effort suffix surrounds it.
 */
export function isFreeModel(model: string): boolean {
  const id = model.split("#")[0] ?? "";
  return id.slice(id.lastIndexOf("/") + 1).endsWith("-free");
}

/** A required machine setting, or the dispatch failure that names it. */
function setting(env: NodeJS.ProcessEnv, name: string, what: string): string {
  const value = env[name]?.trim();
  if (!value) throw new DispatchError(`${name} is not set: ${what}`, 1);
  return value;
}

/** The executable and model this machine dispatches: repo code names neither. */
function dispatchTarget(
  env: NodeJS.ProcessEnv,
  model: string | undefined,
): { binary: string; model: string } {
  return {
    binary: setting(
      env,
      "FACTORY_DISPATCH_BIN",
      "name the harness executable to spawn",
    ),
    model:
      model ??
      setting(
        env,
        "FACTORY_DISPATCH_MODEL",
        "name the model as <provider>/<model>[#effort]",
      ),
  };
}

/** The event log dir: FACTORY_BOOTSTRAP_RUNS, default ~/.local/share/factory/bootstrap-runs. */
export function logsDir(env: NodeJS.ProcessEnv): string {
  return path.resolve(
    envOr(
      env,
      "FACTORY_BOOTSTRAP_RUNS",
      path.join(os.homedir(), ".local/share/factory/bootstrap-runs"),
    ),
  );
}

/** The free-tier slot dir: FACTORY_SLOT_DIR, default ~/.local/share/factory/slots. */
export function slotDir(env: NodeJS.ProcessEnv): string {
  return path.resolve(
    envOr(
      env,
      "FACTORY_SLOT_DIR",
      path.join(os.homedir(), ".local/share/factory/slots"),
    ),
  );
}

/** The harness run timeout: FACTORY_DISPATCH_TIMEOUT, default 3h. */
export function dispatchTimeout(env: NodeJS.ProcessEnv): string {
  return envOr(env, "FACTORY_DISPATCH_TIMEOUT", "3h");
}

const DURATION_UNITS_MS: Record<string, number> = {
  s: 1000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
};

/** The longest delay a timer takes (a signed 32-bit millisecond count). */

/**
 * Milliseconds of a GNU `timeout` duration (`NUMBER[s|m|h|d]`, seconds without
 * a suffix, decimals allowed), or undefined for `0`, which means no limit. The
 * dispatch used to run under GNU timeout, which macOS does not ship.
 */
export function parseTimeoutInterval(text: string): number | undefined {
  const match = /^(\d+(?:\.\d+)?|\.\d+)([smhd]?)$/.exec(text.trim());
  if (!match) throw new DispatchError(`invalid time interval '${text}'`, 1);
  const ms = Number(match[1]) * (DURATION_UNITS_MS[match[2] || "s"] ?? 1000);
  return ms === 0 ? undefined : Math.min(ms, MAX_TIMER_DELAY_MS);
}

async function assignmentMessage(name: string, wt: string): Promise<string> {
  const builtinDir = path.join(packageRoot, "prompts");
  const overrideDir = path.join(wt, ".factory/prompts");
  try {
    const { loadPromptLibrary } = await import("../../kernel/prompts.js");
    const library = loadPromptLibrary({
      builtinDir,
      overrideDirs: [overrideDir],
    });
    return library
      .render("bootstrap-assignment", { name, worktree: wt })
      .trim();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const fragment = /Prompt fragment "([^"]+)" not found/.exec(message)?.[1];
    if (
      fragment === "bootstrap-assignment" ||
      fragment === "top/messages/bootstrap-assignment"
    ) {
      throw new DispatchError(
        `bootstrap-assignment prompt template not found at ${builtinDir}/top/messages/bootstrap-assignment.md or ${overrideDir}/top/messages/bootstrap-assignment.md`,
        1,
      );
    }
    if (fragment) {
      throw new DispatchError(
        `bootstrap-assignment prompt template names missing fragment "${fragment}"`,
        1,
      );
    }
    throw new DispatchError(
      `bootstrap-assignment template contains unresolved tags: ${message}`,
      1,
    );
  }
}

/** A failing child with its captured output on stderr, or undefined. */
function runMust(
  cmd: string,
  args: readonly string[],
  opts: { cwd: string; env: NodeJS.ProcessEnv },
): { code: number; stdout: string; stderr: string } {
  const res = runSync(cmd, args, opts);
  if (res.code !== 0) throw new DispatchError(res.stderr.trim(), res.code);
  return res;
}

/** One log line's event folded into the summary, as the old jq did. */
function applyEvent(summary: LogSummary, event: unknown): void {
  const obj = event as Record<string, unknown>;
  if (obj.type === "step_start" && !summary.session) {
    summary.session = String(obj.sessionID ?? "");
  }
  if (obj.type === "step_finish") summary.steps += 1;
  if (obj.type === "tool_use") summary.toolCalls += 1;
  if (obj.type === "error") summary.errors.push(obj.error);
  if (obj.type === "text") {
    const part = obj.part as { text?: unknown } | undefined;
    if (typeof part?.text === "string") summary.finalText = part.text;
  }
}

/** Reads one JSONL log; a missing or unreadable file is an empty summary. */
export async function summarizeLog(log: string): Promise<LogSummary> {
  const summary: LogSummary = {
    session: "",
    steps: 0,
    toolCalls: 0,
    errors: [],
    finalText: "",
  };
  if (!fs.existsSync(log)) return summary;
  const lines = createInterface({
    input: fs.createReadStream(log),
    crlfDelay: Infinity,
  });
  for await (const line of lines) {
    // A malformed JSONL line is not an event; the summary copies the rest.
    const event = parseJsonLine(line);
    if (event === undefined) continue;
    applyEvent(summary, event);
  }
  return summary;
}

/** Prints the same summary the old dispatch.sh's jq pipeline printed. */
function printSummary(
  name: string,
  model: string,
  status: number,
  log: string,
  sum: LogSummary,
): void {
  logger.info(`assignment=${name} model=${model} exit=${status} log=${log}`);
  logger.info(`session=${sum.session}`);
  logger.info(`steps=${sum.steps} tool_calls=${sum.toolCalls}`);
  logger.info("errors:");
  for (const err of sum.errors.slice(-3)) logger.info(JSON.stringify(err));
  logger.info("final text:");
  logger.info(sum.finalText.slice(0, 1500));
}

/**
 * Runs one assignment through the harness CLI in its worktree, printing the
 * summary the old dispatch.sh printed and returning its exit code. A missing
 * name prints usage and returns 1; a missing executable or model is a hard
 * error, as is a failed worktree add or install.
 */
export async function dispatchAssignment(
  opts: DispatchOptions,
): Promise<number> {
  const env = opts.env ?? process.env;
  if (!opts.name) {
    logger.error("usage: dispatch.sh <assignment> [model]");
    return 1;
  }
  const name = opts.name;
  const { binary, model } = dispatchTarget(env, opts.model);
  const root = path.resolve(opts.root);
  const lower = name.toLowerCase();
  const wt = path.join(path.dirname(root), lower);
  const logs = logsDir(env);
  fs.mkdirSync(logs, { recursive: true });
  const free = isFreeModel(model);
  const slots = slotDir(env);
  if (free) fs.mkdirSync(slots, { recursive: true });

  const log = path.join(logs, `${name}-${stampNow(opts.now)}.jsonl`);
  if (!fs.existsSync(wt)) {
    // Loaded lazily: the bootstrap shell faces import this module without
    // the kernel graph.
    const { addWorktree } = await import("../../kernel/worktree.js");
    const added = await addWorktree(
      root,
      wt,
      { branch: `factory-v3-${lower}`, startPoint: "factory-v3" },
      { quiet: true, env, allowFail: true },
    );
    if (added.code !== 0) {
      throw new DispatchError(
        added.stderr.trim() ||
          `git worktree add failed with exit ${added.code}`,
        added.code,
      );
    }
  }
  if (!fs.existsSync(path.join(wt, "plugins/software-factory"))) {
    throw new DispatchError(`no plugins/software-factory in ${wt}`, 1);
  }
  runMust("bun", ["install", "--frozen-lockfile", "--silent"], {
    cwd: path.join(wt, "plugins/software-factory"),
    env,
  });

  // The shell's empty-means-unset rule: an empty MESSAGE falls back to the
  // rendered assignment template.
  const message = env.MESSAGE ? env.MESSAGE : await assignmentMessage(name, wt);
  const status = await runHarness({
    name,
    model,
    binary,
    /** One slot per harness executable, so two free runs never overlap. */
    lock: path.join(slots, `${path.basename(binary)}-free.lock`),
    wt,
    free,
    env,
    message,
    log,
  });
  const sum = await summarizeLog(log);
  printSummary(name, model, status, log, sum);
  return status;
}

/** How often a queued free-tier run looks at the slot again. */
const SLOT_POLL_MS = 250;

/** A slot file with no pid this old was abandoned by a claimant that died. */
const UNWRITTEN_CLAIM_MS = 5000;

/** Takes the slot when it is free or its holder died; false while a live run holds it. */
export function tryTakeSlot(lock: string): boolean {
  try {
    fs.writeFileSync(lock, `${process.pid}\n`, { flag: "wx" });
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
  }
  const holder = Number.parseInt(fs.readFileSync(lock, "utf8"), 10);
  // No pid yet is a claim between its create and its write; it is stale only
  // once the claimant had ample time to write (it died in between).
  const claimed = Number.isNaN(holder)
    ? Date.now() - fs.statSync(lock).mtimeMs > UNWRITTEN_CLAIM_MS
    : !hostOs().isProcessAlive(holder);
  if (claimed) removeFileSync(lock);
  return false;
}

/**
 * Holds the slot lock around `run`, queueing behind a live holder (LOG D14).
 * The lock is a pid file claimed exclusively: `flock` is not on macOS.
 */
async function withSlot<T>(lock: string, run: () => Promise<T>): Promise<T> {
  while (!tryTakeSlot(lock)) {
    await new Promise((resolve) => setTimeout(resolve, SLOT_POLL_MS));
  }
  try {
    return await run();
  } finally {
    removeFileSync(lock);
  }
}

/** The exit code GNU `timeout` reports when it stops the command. */
const TIMED_OUT_EXIT = 124;

/** Spawns the harness executable under the dispatch timeout; its exit code (124 on timeout). */
async function spawnHarness(opts: {
  binary: string;
  args: string[];
  wt: string;
  env: NodeJS.ProcessEnv;
  log: string;
}): Promise<number> {
  const limit = parseTimeoutInterval(dispatchTimeout(opts.env));
  const stdoutFd = fs.openSync(opts.log, "w");
  const stderrFd = fs.openSync(`${opts.log}.stderr`, "w");
  try {
    return await new Promise<number>((resolve, reject) => {
      const child = spawn(opts.binary, opts.args, {
        windowsHide: true,
        cwd: opts.wt,
        env: opts.env,
        stdio: ["ignore", stdoutFd, stderrFd],
      });
      let timedOut = false;
      const timer =
        limit === undefined
          ? undefined
          : setTimeout(() => {
              timedOut = true;
              // The child leads no POSIX group; on Windows only a tree kill
              // reaches the processes it started.
              if (hostOs().platform === "windows" && child.pid !== undefined)
                hostOs().killGroup(child.pid, "SIGTERM");
              else child.kill("SIGTERM");
            }, limit);
      child.on("error", (err) => {
        clearTimeout(timer);
        reject(new DispatchError(err.message, 127));
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        resolve(timedOut ? TIMED_OUT_EXIT : (code ?? 1));
      });
    });
  } finally {
    fs.closeSync(stdoutFd);
    fs.closeSync(stderrFd);
  }
}

/** Runs the harness CLI for one assignment, under the timeout and, for a free model, the slot. */
async function runHarness(opts: {
  name: string;
  model: string;
  binary: string;
  lock: string;
  wt: string;
  free: boolean;
  env: NodeJS.ProcessEnv;
  message: string;
  log: string;
}): Promise<number> {
  const cliArgs: string[] = [
    "run",
    "--auto",
    "--archived",
    "--format",
    "json",
    "--title",
    `bootstrap ${opts.name}`,
    "-m",
    opts.model,
  ];
  if (opts.env.SESSION) cliArgs.push("-s", opts.env.SESSION);
  cliArgs.push(opts.message);
  const run = () =>
    spawnHarness({
      binary: opts.binary,
      args: cliArgs,
      wt: opts.wt,
      env: opts.env,
      log: opts.log,
    });
  return opts.free ? withSlot(opts.lock, run) : run();
}
