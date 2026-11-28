import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { probeOmpAuth } from "../../src/harness/omp/auth.js";
import { OmpRuntime } from "../../src/harness/omp/runtime.js";

const MODELS = JSON.stringify({
  models: [
    { provider: "dead", id: "m", selector: "dead/m" },
    { provider: "live", id: "m", selector: "live/m" },
  ],
});

const STUB = `#!/bin/sh
case "$*" in
  *"models --json"*)
    printf '%s\\n' '${MODELS}'
    exit 0
    ;;
  *"token dead"*)
    printf '%s\\n' 'No active credential found for provider "dead".' >&2
    exit 1
    ;;
  *"token live"*) exit 0 ;;
  *"--model @dead"*)
    printf '%s\\n' 'Unauthorized: invalid api key' >&2
    exit 1
    ;;
  *"--model @live"*)
    printf '%s\\n' 'OK'
    exit 0
    ;;
esac
printf '%s\\n' "unexpected args: $*" >&2
exit 9
`;

interface Stub {
  runtime: OmpRuntime;
  cleanup(): void;
}

function stubRuntime(): Stub {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "omp-auth-"));
  const binary = path.join(root, "omp");
  fs.writeFileSync(binary, STUB, { mode: 0o755 });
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
      });
      expect(await probeOmpAuth(runtime, { id: "live/m" })).toEqual({
        ok: true,
      });
    } finally {
      cleanup();
    }
  });

  it("prompts a chain alias and refuses a rejected credential", async () => {
    const { runtime, cleanup } = stubRuntime();
    try {
      expect(await probeOmpAuth(runtime, { id: "@dead" })).toEqual({
        ok: false,
        details: "Unauthorized: invalid api key",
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
