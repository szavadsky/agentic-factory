/**
 * Claim text and proof for the host test-slot pool: the `<pid> <token>` claim
 * each holder writes, parsing it, and proving a claim stale only by exit or
 * pid reuse. Reads claim files and builds holder evidence for the pool's
 * timeout error.
 */
import fs from "node:fs";
import path from "node:path";
import type { OsProcess } from "./os/types.js";
import type { ClaimRead, SlotRequest } from "./test-slots-types.js";

/** One snapshot indexed by pid; undefined when the host cannot read its table. */
export function processSnapshot(
  request: SlotRequest,
): Map<number, OsProcess> | undefined {
  const table = request.hostOs.processes();
  if (table === undefined) return undefined;
  const byPid = new Map<number, OsProcess>();
  for (const proc of table) byPid.set(proc.pid, proc);
  return byPid;
}

/** The claim this invocation writes: `<pid> <legacy start token>`. */
export function claimText(request: SlotRequest, pid: number): string {
  return `${pid} ${request.hostOs.processStartTime?.(pid) ?? "-"}`;
}

/** A parsed claim: the holder pid and everything after the first separator. */
interface ParsedClaim {
  pid: number;
  token: string;
}

/**
 * Parses `pid token` (the token may hold spaces: darwin `ps lstart`), so
 * split at the first separator only. A trailing newline is not part of it.
 */
function parseClaim(claim: string): ParsedClaim | undefined {
  const separator = claim.indexOf(" ");
  if (separator < 0) return undefined;
  const pid = Number(claim.slice(0, separator));
  const token = claim.slice(separator + 1).replace(/[\r\n]+$/, "");
  if (!Number.isSafeInteger(pid) || pid <= 0 || token === "") return undefined;
  return { pid, token };
}

/**
 * True only when the claim is proven dead or reused: the liveness probe says
 * its pid is gone, or a readable start token differs from the recorded one
 * (all-digit tokens are tokens, not epoch ms). Unparsable claims, tokenless
 * `-` claims, and claims whose start token cannot be read right now are never
 * stale: age and uncertainty keep the slot occupied until exit or reuse is
 * proven, bounded by the caller's timeout and holder evidence.
 */
export function isStale(claimTextValue: string, request: SlotRequest): boolean {
  const claim = parseClaim(claimTextValue);
  if (claim === undefined) return false;
  if (
    request.hostOs.isProcessAlive !== undefined &&
    !request.hostOs.isProcessAlive(claim.pid)
  ) {
    return true;
  }
  if (claim.token === "-") return false;
  const actual = request.hostOs.processStartTime?.(claim.pid);
  return actual !== undefined && actual !== claim.token;
}

export function readClaimState(file: string): ClaimRead {
  try {
    return { kind: "text", text: fs.readFileSync(file, "utf8") };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { kind: "absent" };
    }
    return { kind: "unreadable" };
  }
}

/** A readable claim's text; absent or unreadable claims read as undefined. */
export function claimTextAt(file: string): string | undefined {
  const read = readClaimState(file);
  return read.kind === "text" ? read.text : undefined;
}

/** Current holder lines for the timeout error, one per held slot. */
export function currentHolders(request: SlotRequest): string[] {
  const holders: string[] = [];
  for (let index = 0; index < request.slots; index++) {
    const file = path.join(request.dir, `slot-${index}`);
    const read = readClaimState(file);
    if (read.kind === "absent") continue;
    if (read.kind === "unreadable") {
      holders.push(`${file} held by an unknown pid (unreadable claim)`);
      continue;
    }
    const parsed = parseClaim(read.text);
    holders.push(
      parsed === undefined
        ? `${file} held by an unknown pid`
        : `${file} held by pid ${parsed.pid}`,
    );
  }
  return holders;
}
