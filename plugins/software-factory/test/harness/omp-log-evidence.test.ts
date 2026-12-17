import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { classifyOmpTurn } from "../../src/harness/omp/classify.js";
import { readOmpLogEvidence } from "../../src/harness/omp/log-evidence.js";
import { makeTmp } from "../helpers/tmp.js";

const SPOOL_ERROR =
  'level=error message="RPC output delivery failed" error="Error: RPC output spool limit of 134217728 undelivered bytes exceeded"';

let home: string;
let logs: string;

beforeEach(() => {
  home = makeTmp("omp-log-evidence-");
  logs = path.join(home, ".omp", "logs");
  fs.mkdirSync(logs, { recursive: true });
});

afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true });
});

function writeLog(pid: number, lines: string[]): string {
  const file = path.join(logs, `omp.2026-12-16.${pid}.log`);
  fs.writeFileSync(file, `${lines.join("\n")}\n`, "utf8");
  return file;
}

describe("readOmpLogEvidence", () => {
  it("returns the last error lines of the process's own log", () => {
    const file = writeLog(4242, [
      "level=debug message=start",
      "level=error message=first",
      SPOOL_ERROR,
      'level=debug message="Session exit recorded" reason=dispose',
    ]);
    const evidence = readOmpLogEvidence(4242, 0, { HOME: home });
    expect(evidence).toEqual({
      path: file,
      errors: ["level=error message=first", SPOOL_ERROR],
    });
  });

  it("reads the JSON lines omp writes today", () => {
    const json = JSON.stringify({
      timestamp: "2026-12-16T10:00:00.000Z",
      level: "error",
      pid: 4242,
      message: "RPC output delivery failed",
      error:
        "Error: RPC output spool limit of 134217728 undelivered bytes exceeded",
    });
    const file = writeLog(4242, [
      JSON.stringify({ level: "debug", message: "start" }),
      json,
    ]);
    const evidence = readOmpLogEvidence(4242, 0, { HOME: home });
    expect(evidence).toEqual({ path: file, errors: [json] });
    const stop = classifyOmpTurn({
      failure: { code: 1, signal: null, stderr: "", log: evidence },
    });
    expect(stop).toMatchObject({ cause: "crash", remedy: "redirect-output" });
  });

  it("ignores another pid's log, a log older than the spawn, and an error-free log", () => {
    writeLog(1111, [SPOOL_ERROR]);
    writeLog(4242, ["level=debug message=fine"]);
    expect(readOmpLogEvidence(2222, 0, { HOME: home })).toBeUndefined();
    expect(readOmpLogEvidence(4242, 0, { HOME: home })).toBeUndefined();
    expect(
      readOmpLogEvidence(1111, Date.now() + 60_000, { HOME: home }),
    ).toBeUndefined();
  });

  it("follows the XDG state root when set", () => {
    const xdg = path.join(home, "state");
    fs.mkdirSync(path.join(xdg, "omp", "logs"), { recursive: true });
    const file = path.join(xdg, "omp", "logs", "omp.2026-12-16.77.log");
    fs.writeFileSync(file, `${SPOOL_ERROR}\n`);
    expect(
      readOmpLogEvidence(77, 0, { HOME: home, XDG_STATE_HOME: xdg })?.path,
    ).toBe(file);
  });
});

describe("classifyOmpTurn on a crash with omp log evidence", () => {
  it("names an output-spool overflow with the redirect remedy and the log path", () => {
    const stop = classifyOmpTurn({
      failure: {
        code: 1,
        signal: null,
        stderr: "",
        log: { path: "/logs/omp.2026-12-16.4242.log", errors: [SPOOL_ERROR] },
      },
    });
    expect(stop).toMatchObject({
      kind: "infra",
      cause: "crash",
      remedy: "redirect-output",
    });
    const details = (stop as { details: string }).details;
    expect(details).toContain("output spool limit exceeded");
    expect(details).toContain("exit 1, signal none");
    expect(details).toContain("/logs/omp.2026-12-16.4242.log");
    expect(details.length).toBeLessThanOrEqual(500);
  });

  it("keeps an unrecognised logged error as evidence without a remedy", () => {
    const stop = classifyOmpTurn({
      failure: {
        code: 1,
        signal: null,
        stderr: "",
        log: {
          path: "/logs/omp.log",
          errors: ['level=error message="disk exploded" token=abcdef123456'],
        },
      },
    });
    expect(stop).toMatchObject({ kind: "infra", cause: "crash" });
    expect(stop).not.toHaveProperty("remedy");
    const details = (stop as { details: string }).details;
    expect(details).toContain("disk exploded");
    expect(details).not.toContain("abcdef123456");
  });

  it("does not let a log signature override a stderr auth failure", () => {
    const stop = classifyOmpTurn({
      failure: {
        code: 1,
        signal: null,
        stderr: "invalid api key",
        log: { path: "/logs/omp.log", errors: [SPOOL_ERROR] },
      },
    });
    expect(stop).toMatchObject({ kind: "infra", cause: "auth" });
    expect(stop).not.toHaveProperty("remedy");
  });
});
