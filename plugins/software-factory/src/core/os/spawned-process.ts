/**
 * Adapts Node's piped `ChildProcess` to the host spawn surface, so POSIX
 * drivers and non-contained spawns expose the same shape as the native
 * Windows suspended spawn.
 */

import type { ChildProcess } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import type { SpawnedProcess } from "./types.js";

type ExitListener = (
  code: number | null,
  signal: NodeJS.Signals | null,
) => void;
type ErrorListener = (error: Error) => void;

/** A Node child process viewed through `SpawnedProcess`. */
class NodeSpawnedProcess implements SpawnedProcess {
  readonly stdin: Writable;
  readonly stdout: Readable;
  readonly stderr: Readable;

  constructor(
    private readonly child: ChildProcess,
    executable: string,
  ) {
    if (!child.stdin || !child.stdout || !child.stderr) {
      throw new Error(`spawn ${executable}: stdio was not piped`);
    }
    this.stdin = child.stdin;
    this.stdout = child.stdout;
    this.stderr = child.stderr;
  }

  get pid(): number | undefined {
    return this.child.pid;
  }

  on(event: "exit" | "close", listener: ExitListener): void;
  on(event: "error", listener: ErrorListener): void;
  on(
    event: "exit" | "close" | "error",
    listener: ExitListener | ErrorListener,
  ): void {
    this.child.on(event, listener as never);
  }

  once(event: "exit" | "close", listener: ExitListener): void;
  once(event: "error", listener: ErrorListener): void;
  once(
    event: "exit" | "close" | "error",
    listener: ExitListener | ErrorListener,
  ): void {
    this.child.once(event, listener as never);
  }

  kill(signal?: NodeJS.Signals | number): boolean {
    return this.child.kill(signal);
  }
}

/** Views `child`, spawned with piped stdio, as a `SpawnedProcess`. */
export function nodeSpawnedProcess(
  child: ChildProcess,
  executable: string,
): SpawnedProcess {
  return new NodeSpawnedProcess(child, executable);
}
