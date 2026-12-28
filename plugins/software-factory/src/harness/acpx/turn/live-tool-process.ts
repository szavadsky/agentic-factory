/**
 * Live subprocess check for an open tool call: distinguishes a silent build
 * or test still running below the prompt leader from a hung agent.
 */

import fs from "node:fs";
import path from "node:path";
import { hostOs } from "../../../core/os/index.js";
import type { OsProcess, ProcessCommand } from "../../../core/os/types.js";
import {
  currentLaunchId,
  parseSeamMarker,
  seamInScope,
} from "../../../core/seam-marker.js";
import { sampleAcpxProcesses } from "./processes.js";

function indexChildrenByPpid(
  processes: readonly OsProcess[],
): Map<number, OsProcess[]> {
  const childrenByPpid = new Map<number, OsProcess[]>();
  for (const proc of processes) {
    let children = childrenByPpid.get(proc.ppid);
    if (children === undefined) {
      children = [];
      childrenByPpid.set(proc.ppid, children);
    }
    children.push(proc);
  }
  return childrenByPpid;
}

function resolveExecutablePath(executable: string): string | undefined {
  if (!executable) return undefined;
  if (executable.includes("/") || executable.includes("\\")) {
    return executable;
  }
  const envPath = process.env.PATH ?? "";
  for (const dir of envPath.split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, executable);
    try {
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      // Entry missing or unreadable; keep scanning PATH.
    }
  }
  return undefined;
}

/** Reads the `#!` interpreter tokens of `executable`, or undefined for binaries or unreadable files. */
export function readShebang(executable: string): readonly string[] | undefined {
  const filePath = resolveExecutablePath(executable);
  if (filePath === undefined) return undefined;
  let fd: number | undefined;
  try {
    fd = fs.openSync(filePath, "r");
    const buffer = Buffer.alloc(256);
    const bytesRead = fs.readSync(fd, buffer, 0, buffer.length, 0);
    if (bytesRead < 2 || buffer[0] !== 0x23 || buffer[1] !== 0x21) {
      return undefined;
    }
    const text = buffer.subarray(2, bytesRead).toString("utf8");
    const newline = text.indexOf("\n");
    const line = (newline >= 0 ? text.slice(0, newline) : text).trim();
    const tokens = line.split(/\s+/).filter(Boolean);
    return tokens.length > 0 ? tokens : undefined;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Descriptor already closed or invalid after a failed read.
      }
    }
  }
}

function sameTokenSequence(
  lead: readonly string[],
  candidate: readonly string[],
): boolean {
  if (lead.length !== candidate.length || candidate.length === 0) return false;
  if (path.basename(lead[0]!) !== path.basename(candidate[0]!)) return false;
  for (let i = 1; i < candidate.length; i += 1) {
    if (lead[i] !== candidate[i]) return false;
  }
  return true;
}

function matchesShebangLead(
  lead: readonly string[],
  shebang: readonly string[] | undefined,
): boolean {
  if (shebang === undefined || shebang.length === 0) return false;
  if (sameTokenSequence(lead, shebang)) return true;
  if (path.basename(shebang[0]!) === "env" && shebang.length >= 2) {
    const rest = shebang[1] === "-S" ? shebang.slice(2) : shebang.slice(1);
    if (sameTokenSequence(lead, rest)) return true;
  }
  return false;
}

/**
 * Whether `command` is the unwrapped prompt command itself: exact argv, or
 * leading interpreter tokens matching `shebang` (never an arbitrary wrapper or
 * forwarding supervisor such as `timeout 60` or anything before `--`).
 */
export function matchesWrappedCommand(
  command: ProcessCommand,
  expected: readonly string[],
  shebang?: readonly string[],
): boolean {
  if (expected.length === 0) return false;
  if ("argv" in command) {
    const { argv } = command;
    if (argv.length < expected.length) return false;
    const offset = argv.length - expected.length;
    if (!expected.every((part, i) => argv[offset + i] === part)) return false;
    if (offset === 0) return true;
    if (argv[offset - 1] === "--") return false;
    return matchesShebangLead(argv.slice(0, offset), shebang);
  }
  const line = command.line.trim();
  const suffix = expected.join(" ");
  if (line === suffix) return true;
  if (!line.endsWith(suffix)) return false;
  const prefix = line.slice(0, line.length - suffix.length);
  if (!/\s+$/.test(prefix) || /(?:^|\s)--\s+$/.test(prefix)) return false;
  const lead = prefix.trim().split(/\s+/).filter(Boolean);
  return matchesShebangLead(lead, shebang);
}

/**
 * Finds the wrapped prompt command beneath `startPid` and returns only the
 * ancestor chain between `startPid` and it (never siblings, so a detached tool
 * child reparented to an inner wrapper such as a PID-1 sandbox stays visible).
 */
export function findWrappedCommandChain(
  childrenByPpid: ReadonlyMap<number, readonly OsProcess[]>,
  startPid: number,
  expected: readonly string[],
  readCommand: (pid: number) => ProcessCommand | undefined,
  shebang?: readonly string[],
): { wrapperPids: number[]; commandPid: number } | undefined {
  const parentOf = new Map<number, number>();
  const visited = new Set<number>([startPid]);
  const queue = [startPid];
  for (let i = 0; i < queue.length; i += 1) {
    const pid = queue[i]!;
    if (pid === process.pid) continue;
    const command = readCommand(pid);
    if (
      command !== undefined &&
      matchesWrappedCommand(command, expected, shebang)
    ) {
      const wrapperPids: number[] = [];
      let ancestor = parentOf.get(pid);
      while (ancestor !== undefined) {
        wrapperPids.push(ancestor);
        ancestor = parentOf.get(ancestor);
      }
      return { wrapperPids, commandPid: pid };
    }
    for (const child of childrenByPpid.get(pid) ?? []) {
      if (visited.has(child.pid)) continue;
      visited.add(child.pid);
      parentOf.set(child.pid, pid);
      queue.push(child.pid);
    }
  }
  return undefined;
}

const CONSOLE_HOSTS = new Set(["conhost.exe", "openconsole.exe"]);

/** Console hosts are operating-system infrastructure below any console process, never tool work. */
function isConsoleHost(proc: OsProcess): boolean {
  return proc.name !== undefined && CONSOLE_HOSTS.has(proc.name);
}

function hasSeamDescendant(
  processes: readonly OsProcess[],
  ignoredPids: ReadonlySet<number>,
  seam: { launchId: string; seamId: string },
): boolean {
  for (const proc of processes) {
    if (
      proc.pid === process.pid ||
      ignoredPids.has(proc.pid) ||
      proc.seam === undefined
    ) {
      continue;
    }
    const marker = parseSeamMarker(proc.seam);
    if (
      marker?.launchId === seam.launchId &&
      seamInScope(marker.seamId, seam.seamId)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Whether any live process outside `ignoredPids` runs below `rootPids` (or
 * carries a marker inside `seam`). Infrastructure wrappers stay in
 * `ignoredPids` so an idle queue owner or agent never reads as a live tool,
 * while their descendants still count.
 */
export function hasDescendantProcess(
  processes: readonly OsProcess[],
  rootPids: ReadonlySet<number>,
  ignoredPids: ReadonlySet<number>,
  seam?: { launchId: string; seamId: string },
): boolean {
  const childrenByPpid = indexChildrenByPpid(processes);
  const visited = new Set<number>(rootPids);
  const queue = [...rootPids].filter((pid) => pid > 0);
  for (let i = 0; i < queue.length; i += 1) {
    const parentPid = queue[i]!;
    for (const child of childrenByPpid.get(parentPid) ?? []) {
      if (child.pid === process.pid || visited.has(child.pid)) continue;
      // A console host is no work of its own, but a tool can run below it.
      if (!ignoredPids.has(child.pid) && !isConsoleHost(child)) return true;
      visited.add(child.pid);
      queue.push(child.pid);
    }
  }
  return seam !== undefined && hasSeamDescendant(processes, ignoredPids, seam);
}

/** Adds any alive sampled queue owner / agent pids as ignored roots. */
function addSampledAcpxRoots(
  opts: { cliPid: number; sessionName?: string; homeDir?: string },
  rootPids: Set<number>,
  ignoredPids: Set<number>,
): void {
  if (!opts.sessionName) return;
  const sampled = sampleAcpxProcesses({
    sessionName: opts.sessionName,
    cliPid: opts.cliPid,
    ...(opts.homeDir !== undefined ? { homeDir: opts.homeDir } : {}),
  }).sample;
  for (const fact of [sampled.queueOwner, sampled.agent]) {
    if (!fact?.alive) continue;
    rootPids.add(fact.pid);
    ignoredPids.add(fact.pid);
  }
}

/** Adds the leader/wrapper/wrapped-command roots; false when a sandboxed command pid is unresolved. */
function addLeaderRoots(opts: {
  processes: readonly OsProcess[];
  cliPid: number;
  harnessPid: number | undefined;
  sandboxCommand: readonly string[] | undefined;
  readCommand: ((pid: number) => ProcessCommand | undefined) | undefined;
  rootPids: Set<number>;
  ignoredPids: Set<number>;
}): boolean {
  if (opts.sandboxCommand === undefined) {
    opts.rootPids.add(opts.cliPid);
    if (opts.harnessPid !== undefined) opts.rootPids.add(opts.harnessPid);
    return true;
  }
  const shebang =
    opts.sandboxCommand.length > 0
      ? readShebang(opts.sandboxCommand[0]!)
      : undefined;
  const chain = opts.readCommand
    ? findWrappedCommandChain(
        indexChildrenByPpid(opts.processes),
        opts.harnessPid ?? opts.cliPid,
        opts.sandboxCommand,
        opts.readCommand,
        shebang,
      )
    : undefined;
  if (chain === undefined) return false;
  for (const pid of [...chain.wrapperPids, chain.commandPid]) {
    opts.rootPids.add(pid);
    opts.ignoredPids.add(pid);
  }
  return true;
}

/**
 * Whether the running prompt currently owns a live tool subprocess. Returns
 * false when the leader is not running, the process table cannot be read, or
 * a wrapped spawn has not yet reported/located its wrapped command pid (so a
 * wrapper's own prompt command is never mistaken for a tool subprocess).
 */
export function hasLiveToolProcess(opts: {
  cliPid: number;
  seamId: string;
  wrapped?: boolean;
  wrappedHarnessPid?: number;
  /** Unwrapped prompt argv when the spawn went through the run-wide sandbox wrapper. */
  sandboxCommand?: readonly string[];
  sessionName?: string;
  homeDir?: string;
}): boolean {
  if (opts.cliPid <= 0) return false;
  if (opts.wrapped && opts.wrappedHarnessPid === undefined) return false;
  const os = hostOs();
  const processes = os.processes();
  if (processes === undefined) return false;
  const harnessPid =
    opts.wrappedHarnessPid !== undefined && opts.wrappedHarnessPid > 0
      ? opts.wrappedHarnessPid
      : undefined;
  const rootPids = new Set<number>();
  const ignoredPids = new Set<number>([process.pid, opts.cliPid]);
  if (harnessPid !== undefined) ignoredPids.add(harnessPid);
  const sandboxResolved = addLeaderRoots({
    processes,
    cliPid: opts.cliPid,
    harnessPid,
    sandboxCommand: opts.sandboxCommand,
    readCommand: os.processCommand,
    rootPids,
    ignoredPids,
  });
  addSampledAcpxRoots(opts, rootPids, ignoredPids);
  if (!sandboxResolved) {
    // Without the wrapped command pid, never scan the seam marker (it matches
    // the wrapped command itself); only descend from resolved acpx roots.
    return rootPids.size > 0
      ? hasDescendantProcess(processes, rootPids, ignoredPids)
      : false;
  }
  return hasDescendantProcess(processes, rootPids, ignoredPids, {
    launchId: currentLaunchId(),
    seamId: opts.seamId,
  });
}
