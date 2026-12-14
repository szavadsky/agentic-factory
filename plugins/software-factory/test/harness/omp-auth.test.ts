import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { probeOmpAuth } from "../../src/harness/omp/auth.js";
import { OmpRuntime } from "../../src/harness/omp/runtime.js";
import { writeStubExecutable } from "../helpers/stub-exe.js";
import { makeTmp } from "../helpers/tmp.js";

const MODELS = JSON.stringify({
  models: [
    { provider: "dead", id: "m", selector: "dead/m" },
    { provider: "live", id: "m", selector: "live/m" },
    { provider: "bad", id: "m", selector: "bad/m" },
  ],
});

const STUB = `
const argv = process.argv.slice(2);
const joined = argv.join(" ");
if (joined.includes("models --json")) {
  process.stdout.write(${JSON.stringify(MODELS)} + "\\n");
  process.exit(0);
}
const tokenIndex = argv.indexOf("token");
if (tokenIndex >= 0) {
  const provider = argv[tokenIndex + 1];
  if (provider === "dead") {
    process.stderr.write('No active credential found for provider "dead".\\n');
    process.exit(1);
  }
  if (provider === "live") process.exit(0);
  if (provider === "bad") {
    process.stderr.write("Unauthorized: invalid api key\\n");
    process.exit(1);
  }
}
const modelIndex = argv.indexOf("--model");
const model = modelIndex >= 0 ? argv[modelIndex + 1] : "";
if (model === "@dead") {
  process.stderr.write("Unauthorized: invalid api key\\n");
  process.exit(1);
}
if (model === "@live") {
  process.stdout.write("OK\\n");
  process.exit(0);
}
process.stderr.write("unexpected args: " + joined + "\\n");
process.exit(9);
`;

interface Stub {
  runtime: OmpRuntime;
  cleanup(): void;
}

function stubRuntime(): Stub {
  const root = makeTmp("omp-auth-");
  const binary = writeStubExecutable(root, "omp", STUB);
  const sessionDir = path.join(root, "sessions");
  return {
    runtime: new OmpRuntime({ sessionDir, retention: "short", binary }),
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

describe("omp auth probe", () => {
  it("refuses a catalog model whose provider has no credential", async () => {
    const { runtime, cleanup } = stubRuntime();
    try {
      expect(await probeOmpAuth(runtime, { id: "dead/m" })).toEqual({
        ok: false,
        details: 'No active credential found for provider "dead".',
        fault: "config",
      });
      expect(await probeOmpAuth(runtime, { id: "bad/m" })).toEqual({
        ok: false,
        details: "Unauthorized: invalid api key",
        fault: "transient",
      });
      expect(await probeOmpAuth(runtime, { id: "live/m" })).toEqual({
        ok: true,
      });
    } finally {
      cleanup();
    }
  });

  it("blesses a chain alias without a live prompt", async () => {
    const { runtime, cleanup } = stubRuntime();
    try {
      expect(await probeOmpAuth(runtime, { id: "@dead" })).toEqual({
        ok: true,
      });
      expect(await probeOmpAuth(runtime, { id: "@live" })).toEqual({
        ok: true,
      });
    } finally {
      cleanup();
    }
  });

  it("leaves an unlisted plain model to the model check", async () => {
    const { runtime, cleanup } = stubRuntime();
    try {
      expect(await probeOmpAuth(runtime, { id: "ghost" })).toEqual({
        ok: true,
      });
    } finally {
      cleanup();
    }
  });
});
