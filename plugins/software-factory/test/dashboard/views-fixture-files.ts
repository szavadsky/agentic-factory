import fs from "node:fs";
import path from "node:path";
import yaml from "yaml";
import type { TaskTypeDefinition } from "../../src/kernel/types.js";
import { writeTmpFile } from "../helpers/tmp.js";

export interface DashboardFixture {
  root: string;
  goalDir: string;
  recordsDir: string;
  sessionsDir: string;
}

export function writeYaml(base: string, rel: string, value: unknown): void {
  writeTmpFile(base, rel, yaml.stringify(value));
}

export function writeRecord(
  recordsDir: string,
  dir: string,
  started: Record<string, unknown>,
  end: Record<string, unknown> | undefined,
  outcome?: unknown,
): void {
  const base = path.join(recordsDir, dir);
  writeYaml(base, "started.yaml", started);
  if (end !== undefined) writeYaml(base, "end.yaml", end);
  if (outcome !== undefined) {
    writeYaml(
      base,
      path.join("outcome", `${String(started.step)}.yaml`),
      outcome,
    );
  }
}

const TASK_FILES: Record<string, string> = {
  alpha: `---
slug: alpha
title: Alpha task
type: development
deps: [beta, m2, external-dep]
relatedIntentSlugs: [SlugAlpha, SharedSlug]
epic: core
milestone: m1
source: m1
concerns: [c-111]
order: 2
replaces: [old-alpha]
design: [Design Alpha]
envNotes: [Node 20]
---

# Alpha

Done-when: **alpha** body text.
`,
  beta: `---
slug: beta
title: Beta task
type: development
deps: []
epic: core
milestone: m1
source: m1
---

Beta body.
`,
  gamma: `---
slug: gamma
title: Gamma task
type: development
deps: [alpha]
epic: tools
milestone: m2
source: m2
---

Gamma body.
`,
  delta: `---
slug: delta
title: Delta task
type: spike
deps: []
epic: tools
milestone: m2
source: m2
---

Delta body.
`,
};

export const FIXTURE_TASK_TYPES: Record<string, TaskTypeDefinition> = {
  development: {
    flow: "implement-review",
    kind: "development",
    schema: "outcome",
    group: "delivery",
    useWhen: "fixture development work",
  },
  spike: {
    flow: "spike",
    kind: "spike",
    schema: "outcome",
    group: "knowledge",
    useWhen: "fixture spike work",
  },
};

export function writeTasks(goalDir: string): void {
  for (const [slug, content] of Object.entries(TASK_FILES)) {
    writeTmpFile(goalDir, `tasks/${slug}.md`, content);
  }
  writeTmpFile(
    goalDir,
    "plan.md",
    [
      "# Plan: fixture",
      "",
      "## m1 — First milestone",
      "",
      "- `alpha` — Alpha bullet",
      "",
      "## m2 — Second milestone",
      "",
      "## shared-milestone — Shared milestone",
      "",
    ].join("\n"),
  );
}

export function writeTranscripts(sessionsDir: string): string {
  const transcriptsDir = path.join(
    sessionsDir,
    "launch-1",
    "acpx",
    "fake",
    "transcripts",
  );
  fs.mkdirSync(transcriptsDir, { recursive: true });
  const alphaTranscript = path.join(transcriptsDir, "sess-alpha.ndjson");
  const oldTime = new Date(Date.now() - 2 * 60 * 60 * 1000);
  const bigTool = JSON.stringify({
    jsonrpc: "2.0",
    method: "session/update",
    params: {
      update: {
        sessionUpdate: "tool_call",
        name: "edit",
        title: "Big edit frame",
        rawInput: { text: "q".repeat(120_000) },
      },
    },
  });
  const line = (text: string) =>
    JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text },
        },
      },
    });
  writeTmpFile(
    transcriptsDir,
    "sess-alpha.ndjson",
    [
      line("first alpha line"),
      bigTool,
      line("hello alpha"),
      JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          update: {
            sessionUpdate: "agent_thought_chunk",
            content: { type: "text", text: "thinking about slug" },
          },
        },
      }),
    ].join("\n") + "\n",
  );
  fs.utimesSync(alphaTranscript, oldTime, oldTime);

  const orphanTranscript = path.join(transcriptsDir, "sess-orphan.ndjson");
  writeTmpFile(
    transcriptsDir,
    "sess-orphan.ndjson",
    `${JSON.stringify({ jsonrpc: "2.0", method: "initialize", id: 0, params: { protocolVersion: 1 } })}\n`,
  );
  fs.utimesSync(orphanTranscript, oldTime, oldTime);

  writeTmpFile(transcriptsDir, "sess-live.ndjson", `${line("live line")}\n`);
  return alphaTranscript;
}
