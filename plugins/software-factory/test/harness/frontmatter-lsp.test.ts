import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { Subprocess } from "bun";
import { removeTreeSync } from "../../src/core/fs-retry.js";
import {
  startFrontmatterServer,
  taskFileDiagnostics,
} from "../../src/kernel/frontmatter-lsp.js";
import { taskFrontmatterSchema } from "../../src/kernel/tasks.js";
import { FrameReader, sendFrame as send } from "../helpers/lsp-frames.js";
import { makeTmp } from "../helpers/tmp.js";

const VALID = `---
slug: demo
title: Demo task
kind: task
flow: implement-review
---

Why: the body is Markdown, not a second YAML document.
Done: it stays unvalidated.
`;

const INVALID = `---
slug: demo
title: Demo task
kind: banana
flow: implement-review
---

Body.
`;

describe("task file frontmatter diagnostics", () => {
  it("accepts a valid task and ignores the Markdown body", () => {
    expect(taskFileDiagnostics(VALID, "demo")).toEqual([]);
  });

  it("points at the offending frontmatter key", () => {
    const diagnostics = taskFileDiagnostics(INVALID, "demo");
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]!.severity).toBe(1);
    expect(diagnostics[0]!.source).toBe("factory-task");
    expect(diagnostics[0]!.message).toContain("banana");
    // 0-based line 3 is the `kind:` line (the fences are lines 0 and 5).
    expect(diagnostics[0]!.range.start.line).toBe(3);
  });

  it("reports a missing frontmatter block at the first line", () => {
    expect(taskFileDiagnostics("", "demo")).toHaveLength(1);
    const diagnostics = taskFileDiagnostics("# not a task\n", "demo");
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]!.message).toContain("no --- frontmatter ---");
    expect(diagnostics[0]!.range.start.line).toBe(0);
  });

  it("reports a slug that disagrees with the file name", () => {
    const diagnostics = taskFileDiagnostics(VALID, "other");
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]!.message).toContain("slugs are immutable");
    expect(diagnostics[0]!.range.start.line).toBe(1);
  });
});

type TaskKey = keyof typeof taskFrontmatterSchema.shape;

/** A valid value for every key that can stand beside its legacy siblings. */
const VALID_VALUES: Record<Exclude<TaskKey, "type">, string> = {
  slug: "demo",
  title: "Demo task",
  kind: "task",
  flow: "implement-review",
  deps: "[]",
  relatedIntentSlugs: '["Cart"]',
  epic: "epic-one",
  order: "10",
  tier: "default",
  revision: "0",
  base: "other.task",
  replaces: '["old.task"]',
  milestone: "m1",
  concerns: '["c-0123456789"]',
  source: "plan",
  design: '["Design"]',
  envNotes: '["bun install needs the network"]',
  repairTurns: "0",
  turnMinutes: "10",
  advisory: "false",
  fixes: '["c-0123456789"]',
  simpleUpscope: "true",
  onHold: "which store?",
  deferred: "the goal stands without it",
};

const INVALID_VALUES: Record<TaskKey, string> = {
  slug: '""',
  title: '""',
  type: '""',
  kind: "banana",
  flow: '""',
  deps: "nope",
  relatedIntentSlugs: "nope",
  epic: '""',
  order: "nope",
  tier: '""',
  revision: "-1",
  base: '""',
  replaces: "nope",
  milestone: '""',
  concerns: "nope",
  source: "3",
  design: "nope",
  envNotes: "nope",
  repairTurns: "-1",
  turnMinutes: "0",
  advisory: "3",
  fixes: "nope",
  simpleUpscope: "3",
  onHold: '""',
  deferred: '""',
};

/** A task file whose one invalid key sits at `line`, beside every other key. */
function taskWithInvalid(key: TaskKey): { text: string; line: number } {
  const keys = (Object.keys(taskFrontmatterSchema.shape) as TaskKey[]).filter(
    (name) => name === key || name !== "type",
  );
  const entries = keys.map((name) => {
    const value =
      name === key
        ? INVALID_VALUES[key]
        : VALID_VALUES[name as Exclude<TaskKey, "type">];
    return `${name}: ${value}`;
  });
  return {
    text: ["---", ...entries, "---", "", "Body."].join("\n"),
    line: 1 + keys.indexOf(key),
  };
}

describe("task key placement", () => {
  for (const key of Object.keys(taskFrontmatterSchema.shape) as TaskKey[]) {
    it(`places a malformed "${key}" on its own line`, () => {
      const { text, line } = taskWithInvalid(key);
      const diagnostics = taskFileDiagnostics(text, "demo");
      expect(diagnostics).toHaveLength(1);
      expect(diagnostics[0]!.message).toContain(key);
      expect(diagnostics[0]!.range.start.line).toBe(line);
    });
  }

  it("places an undeclared key's diagnostic on that key", () => {
    const text = [
      "---",
      "slug: demo",
      "title: Demo task",
      "kind: task",
      "flow: implement-review",
      "envNote: typo",
      "---",
      "",
      "Body.",
    ].join("\n");
    const diagnostics = taskFileDiagnostics(text, "demo");
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]!.message).toContain('"envNote"');
    expect(diagnostics[0]!.range.start.line).toBe(5);
  });

  it("keeps key positions after a multi-line block scalar", () => {
    const text = [
      "---",
      "slug: demo",
      "title: Demo task",
      "kind: task",
      "flow: implement-review",
      "source: |",
      "  line one",
      "  line two",
      "envNotes: nope",
      "---",
      "",
      "Body.",
    ].join("\n");
    const diagnostics = taskFileDiagnostics(text, "demo");
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]!.range.start.line).toBe(8);
  });

  it("keeps key positions on CRLF files", () => {
    const text = [
      "---",
      "slug: demo",
      "title: Demo task",
      "kind: task",
      "flow: implement-review",
      "envNotes: nope",
      "---",
      "",
      "Body.",
    ].join("\r\n");
    const diagnostics = taskFileDiagnostics(text, "demo");
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]!.range.start.line).toBe(5);
  });
});

interface Message {
  id?: number;
  method?: string;
  result?: { capabilities?: { textDocumentSync?: number } };
  params?: {
    uri?: string;
    diagnostics?: {
      message: string;
      range: { start: { line: number } };
    }[];
  };
}

const SCRIPT = path.join(
  import.meta.dir,
  "..",
  "..",
  "src",
  "kernel",
  "frontmatter-lsp.ts",
);

describe("task frontmatter LSP protocol", () => {
  it("answers initialize and publishes diagnostics on open and change", async () => {
    const dir = makeTmp("frontmatter-lsp-");
    const tasksDir = path.join(dir, "tasks");
    const proc = Bun.spawn([process.execPath, SCRIPT, tasksDir], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      windowsHide: true,
    });
    try {
      const scope1 = await answersInitializePublishesPart1(proc, dir);
      await answersInitializePublishesPart2(proc, dir, scope1);
    } finally {
      proc.kill();
      await proc.exited;
      removeTreeSync(dir);
    }
  });

  it("starts only when run as a script", () => {
    // The test imports the module; importing must not attach stdin handlers
    // or exit the test process.
    expect(typeof startFrontmatterServer).toBe("function");
  });
});

async function answersInitializePublishesPart1(
  proc: Subprocess<"pipe", "pipe", "pipe">,
  dir: string,
) {
  const frames = new FrameReader<Message>(proc.stdout);
  send(proc, { id: 1, method: "initialize", params: {} });
  const initialized = await frames.next();
  expect(initialized.id).toBe(1);
  expect(initialized.result?.capabilities?.textDocumentSync).toBe(1);

  const taskFile = path.join(dir, "tasks", "demo.md");
  fs.mkdirSync(path.dirname(taskFile), { recursive: true });
  fs.writeFileSync(taskFile, INVALID);
  const uri = pathToFileURL(taskFile).href;
  // An open before the buffer has content reports nothing.
  send(proc, {
    method: "textDocument/didOpen",
    params: { textDocument: { uri, languageId: "markdown", version: 1 } },
  });
  const empty = await frames.next();
  expect(empty.params?.diagnostics).toEqual([]);
  send(proc, {
    method: "textDocument/didOpen",
    params: {
      textDocument: {
        uri,
        languageId: "markdown",
        version: 1,
        text: INVALID,
      },
    },
  });
  const opened = await frames.next();
  expect(opened.method).toBe("textDocument/publishDiagnostics");
  expect(opened.params?.uri).toBe(uri);
  expect(opened.params?.diagnostics).toHaveLength(1);
  expect(opened.params?.diagnostics?.[0]?.message).toContain("banana");
  expect(opened.params?.diagnostics?.[0]?.range.start.line).toBe(3);

  send(proc, {
    method: "textDocument/didChange",
    params: {
      textDocument: { uri, version: 2 },
      contentChanges: [{ text: VALID }],
    },
  });
  const changed = await frames.next();
  expect(changed.params?.diagnostics).toEqual([]);

  // A save without text validates the file on disk.
  fs.writeFileSync(taskFile, INVALID);

  return { frames, uri };
}

async function answersInitializePublishesPart2(
  proc: Subprocess<"pipe", "pipe", "pipe">,
  dir: string,
  scope: Awaited<ReturnType<typeof answersInitializePublishesPart1>>,
) {
  const { uri, frames } = scope;
  send(proc, {
    method: "textDocument/didSave",
    params: { textDocument: { uri } },
  });
  const saved = await frames.next();
  expect(saved.params?.diagnostics).toHaveLength(1);
  expect(saved.params?.diagnostics?.[0]?.message).toContain("banana");

  // A Markdown file outside this goal's tasks directory is not a task
  // artifact, even when its parent is named tasks/.
  const other = path.join(dir, "other", "tasks");
  fs.mkdirSync(other, { recursive: true });
  const plan = pathToFileURL(path.join(other, "plan.md")).href;
  send(proc, {
    method: "textDocument/didOpen",
    params: {
      textDocument: {
        uri: plan,
        languageId: "markdown",
        version: 1,
        text: "# plan",
      },
    },
  });
  const ignored = await frames.next();
  expect(ignored.params?.uri).toBe(plan);
  expect(ignored.params?.diagnostics).toEqual([]);

  send(proc, { method: "exit" });
  expect(await proc.exited).toBe(0);
}
