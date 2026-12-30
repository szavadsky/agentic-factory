import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isMap, isScalar, LineCounter, parseDocument } from "yaml";
import type { LspDiagnostic } from "../harness/lsp/types.js";
import { splitTaskFrontmatter } from "./task-frontmatter.js";
import { parseTaskFile } from "./tasks.js";

export type { LspDiagnostic } from "../harness/lsp/types.js";

/**
 * Minimal LSP server for task files: their YAML frontmatter is schema-
 * controlled, but the Markdown body is not YAML, so a YAML language server
 * validates the whole file as two documents and false-reports every body line.
 * This server validates the frontmatter with the kernel parser and speaks just
 * enough LSP for diagnostics on open, change and save. Key positions come from
 * the YAML parser's AST, so every key the file declares is placeable.
 */

interface FrontmatterLayout {
  /** 0-based line of each top-level key the frontmatter declares. */
  keyLines: Map<string, number>;
  /** The line a diagnostic that names no declared key points at. */
  fallback: number;
}

/** The key lines of one file's frontmatter, as the YAML parser reports them. */
function frontmatterLayout(text: string): FrontmatterLayout {
  const sections = splitTaskFrontmatter(text);
  if (!sections) return { keyLines: new Map(), fallback: 0 };
  const counter = new LineCounter();
  const document = parseDocument(sections.yaml, { lineCounter: counter });
  const keyLines = new Map<string, number>();
  if (isMap(document.contents)) {
    for (const pair of document.contents.items) {
      const node = pair.key;
      if (!isScalar(node)) continue;
      const name = node.value;
      if (typeof name !== "string") continue;
      const offset = node.range?.[0];
      // A duplicate key is a parse finding, so the first occurrence wins.
      if (offset === undefined || keyLines.has(name)) continue;
      keyLines.set(name, sections.line + counter.linePos(offset).line - 1);
    }
  }
  return { keyLines, fallback: sections.line };
}

/**
 * Findings the kernel phrases around the field rather than quoting it; the
 * rest quote the field name, so any quoted token is a placement candidate.
 */
const MESSAGE_KEYS: [RegExp, string][] = [
  [/has kind "/, "kind"],
  [/has no title/, "title"],
  [/has type "/, "type"],
  [/declares slug "/, "slug"],
  [/frontmatter "after" is not accepted/, "after"],
];

/** The line a parser message points at: the key it names, else the block. */
function messageLine(message: string, layout: FrontmatterLayout): number {
  for (const [pattern, key] of MESSAGE_KEYS) {
    if (pattern.test(message)) {
      return layout.keyLines.get(key) ?? layout.fallback;
    }
  }
  for (const match of message.matchAll(/"([^"]+)"/g)) {
    const key = match[1];
    if (key === undefined) continue;
    const line = layout.keyLines.get(key);
    if (line !== undefined) return line;
  }
  return layout.fallback;
}

/**
 * Diagnostics for one task file, keyed by its file name (the authoritative
 * slug). Valid frontmatter yields none.
 */
export function taskFileDiagnostics(
  text: string,
  fileSlug: string,
): LspDiagnostic[] {
  let failure: string | undefined;
  try {
    parseTaskFile(text, fileSlug);
  } catch (err) {
    failure = (err as Error).message;
  }
  if (!failure) return [];
  const lines = text.split(/\r?\n/);
  const line = messageLine(failure, frontmatterLayout(text));
  return [
    {
      range: {
        start: { line, character: 0 },
        end: { line, character: (lines[line] ?? "").length },
      },
      severity: 1,
      source: "factory-task",
      message: failure,
    },
  ];
}

function filePath(uri: string): string | undefined {
  if (uri.slice(0, 5).toLowerCase() !== "file:") return undefined;
  try {
    return fileURLToPath(uri);
  } catch {
    return undefined;
  }
}

/** The artifact `tasks/` directory from argv, when the config names it. */
const tasksDir = process.argv[2] ? path.resolve(process.argv[2]) : undefined;

function isTaskFile(file: string): boolean {
  if (!file.endsWith(".md")) return false;
  if (tasksDir)
    return path.relative(path.dirname(path.resolve(file)), tasksDir) === "";
  return path.dirname(file).split(path.sep).includes("tasks");
}

interface Frame {
  jsonrpc?: string;
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
}

function send(message: Record<string, unknown>): void {
  const body = JSON.stringify({ jsonrpc: "2.0", ...message });
  process.stdout.write(
    `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
  );
}

function publish(uri: string, diagnostics: LspDiagnostic[]): void {
  send({
    method: "textDocument/publishDiagnostics",
    params: { uri, diagnostics },
  });
}

function validateTaskDocument(uri: string, text: string): void {
  const file = filePath(uri);
  // An open with no text yet is not an invalid task; wait for content.
  if (!file || !isTaskFile(file) || text.trim() === "") {
    publish(uri, []);
    return;
  }
  try {
    publish(uri, taskFileDiagnostics(text, path.basename(file, ".md")));
  } catch (err) {
    publish(uri, [
      {
        range: {
          start: { line: 0, character: 0 },
          end: { line: 0, character: 0 },
        },
        severity: 1,
        source: "factory-task",
        message: `factory-task: ${(err as Error).message}`,
      },
    ]);
  }
}

/** Answers a request; only `initialize` carries capabilities. */
function handleRequest(frame: Frame, method: string): void {
  if (method === "initialize") {
    send({
      id: frame.id,
      result: {
        capabilities: { textDocumentSync: 1 },
        serverInfo: { name: "factory-task-frontmatter", version: "1" },
      },
    });
    return;
  }
  send({ id: frame.id, result: null });
}

/** The newest change in a `didChange` notification, or empty text. */
function latestChangeText(params: Record<string, unknown>): string {
  const changes = params.contentChanges as { text?: string }[] | undefined;
  return changes?.at(-1)?.text ?? "";
}

/** The save text the client sent, else the file on disk, else empty text. */
function savedText(params: Record<string, unknown>, uri: string): string {
  // Clients ask for the save text only when the server advertises includeText;
  // otherwise the saved file on disk is authoritative.
  const saved = typeof params.text === "string" ? params.text : undefined;
  const file = filePath(uri);
  return (
    saved ?? (file && fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "")
  );
}

/** Applies one document notification; requests arrive only on `handleRequest`. */
function handleNotification(
  method: string,
  params: Record<string, unknown>,
): void {
  if (method === "exit") {
    process.exit(0);
    return;
  }
  const document = params.textDocument as
    | { uri?: string; text?: string }
    | undefined;
  const uri = document?.uri;
  if (!uri) return;
  switch (method) {
    case "textDocument/didOpen":
      validateTaskDocument(uri, document?.text ?? "");
      return;
    case "textDocument/didChange":
      validateTaskDocument(uri, latestChangeText(params));
      return;
    case "textDocument/didSave":
      validateTaskDocument(uri, savedText(params, uri));
      return;
    case "textDocument/didClose":
      publish(uri, []);
      return;
  }
}

function handle(frame: Frame): void {
  const method = frame.method;
  if (!method) return;
  if (frame.id !== undefined) {
    handleRequest(frame, method);
    return;
  }
  handleNotification(method, frame.params ?? {});
}

export function startFrontmatterServer(): void {
  let buffer = Buffer.alloc(0);
  process.stdin.on("data", (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk]);
    for (;;) {
      const headerEnd = buffer.indexOf("\r\n\r\n");
      if (headerEnd < 0) return;
      const header = buffer.subarray(0, headerEnd).toString("ascii");
      const length = /Content-Length:\s*(\d+)/i.exec(header)?.[1];
      if (length === undefined) {
        buffer = buffer.subarray(headerEnd + 4);
        continue;
      }
      const bodyStart = headerEnd + 4;
      const bodyEnd = bodyStart + Number(length);
      if (buffer.length < bodyEnd) return;
      const body = buffer.subarray(bodyStart, bodyEnd).toString("utf8");
      buffer = buffer.subarray(bodyEnd);
      let frame: Frame;
      try {
        frame = JSON.parse(body) as Frame;
      } catch {
        continue;
      }
      handle(frame);
    }
  });
  process.stdin.on("end", () => process.exit(0));
  process.stdin.resume();
}

if (import.meta.main) startFrontmatterServer();
