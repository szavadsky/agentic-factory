import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { OmpLogEvidence } from "./types.js";

/** How much of the log's end is read; a fatal error is the last thing omp logs. */
const TAIL_BYTES = 32 * 1024;
const MAX_ERROR_LINES = 3;
const LOGFMT_ERROR = /\blevel=(?:error|fatal)\b/;
const JSON_ERROR = /"level"\s*:\s*"(?:error|fatal)"/;

/** omp writes JSON lines; logfmt `level=` lines are the older and debug form. */
function isErrorLine(line: string): boolean {
  return LOGFMT_ERROR.test(line) || JSON_ERROR.test(line);
}

/**
 * Directories omp may write `omp.<date>.<pid>.log` to: the XDG state root when
 * set, else the config root (`PI_CONFIG_DIR`, default `.omp`) under home.
 */
function logDirs(env: NodeJS.ProcessEnv): string[] {
  const dirs: string[] = [];
  if (env.XDG_STATE_HOME) {
    dirs.push(path.join(env.XDG_STATE_HOME, "omp", "logs"));
  }
  const home = env.HOME ?? env.USERPROFILE ?? os.homedir();
  dirs.push(path.resolve(home, env.PI_CONFIG_DIR || ".omp", "logs"));
  return dirs;
}

/** The newest `omp.<date>.<pid>.log` written since `sinceMs`, guarding against pid reuse. */
function findLog(
  pid: number,
  sinceMs: number,
  env: NodeJS.ProcessEnv,
): string | undefined {
  const name = new RegExp(`^omp\\.[0-9-]+\\.${pid}\\.log$`);
  let best: { file: string; mtimeMs: number } | undefined;
  for (const dir of logDirs(env)) {
    let entries: string[];
    try {
      entries = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!name.test(entry)) continue;
      const file = path.join(dir, entry);
      try {
        const { mtimeMs } = fs.statSync(file);
        if (mtimeMs >= sinceMs && (!best || mtimeMs > best.mtimeMs)) {
          best = { file, mtimeMs };
        }
      } catch {}
    }
  }
  return best?.file;
}

function readTail(file: string): string {
  const fd = fs.openSync(file, "r");
  try {
    const { size } = fs.fstatSync(fd);
    const length = Math.min(size, TAIL_BYTES);
    const buffer = Buffer.alloc(length);
    fs.readSync(fd, buffer, 0, length, size - length);
    return buffer.toString("utf8");
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * The error lines omp logged for the process `pid`, spawned at `spawnedAtMs`.
 * omp reports some fatal failures only here (an output-spool overflow exits 1
 * with an empty stderr), so a crash record without them is unexplained.
 * Best effort: a missing, unreadable or error-free log is `undefined`.
 */
export function readOmpLogEvidence(
  pid: number,
  spawnedAtMs: number,
  env: NodeJS.ProcessEnv = process.env,
): OmpLogEvidence | undefined {
  if (pid <= 0) return undefined;
  try {
    const file = findLog(pid, spawnedAtMs, env);
    if (!file) return undefined;
    const errors = readTail(file)
      .split(/\r?\n/)
      .filter(isErrorLine)
      .slice(-MAX_ERROR_LINES);
    return errors.length > 0 ? { path: file, errors } : undefined;
  } catch {
    return undefined;
  }
}
