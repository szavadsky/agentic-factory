/**
 * Shell zero-logic lint: tracked `.sh` files only pass arguments (`exec ... "$@"`),
 * so conditionals and loops belong in TypeScript commands, never in shell.
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { walkFiles } from "../src/core/files.js";
import { hostOs } from "../src/core/os/index.js";

const CONDITIONAL_WORDS = new Set(["if", "elif", "case", "[", "[[", "test"]);
const LOOP_WORDS = new Set(["for", "while", "until", "select"]);
const CONTINUING_WORDS = new Set(["!", "then", "else", "do"]);
const ENV_ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*=/;

interface ShellIssue {
  line: number;
  message: string;
}

interface Cursor {
  text: string;
  pos: number;
  line: number;
  issues: ShellIssue[];
}

interface Word {
  unquoted: string;
  hasQuote: boolean;
}

function addIssue(c: Cursor, line: number, message: string): void {
  c.issues.push({ line, message });
}

function skipHorizontal(c: Cursor): void {
  while (c.pos < c.text.length) {
    const ch = c.text[c.pos];
    if (ch !== " " && ch !== "\t" && ch !== "\r") break;
    c.pos += 1;
  }
}

function skipComment(c: Cursor): void {
  while (c.pos < c.text.length && c.text[c.pos] !== "\n") c.pos += 1;
}

function skipSingleQuote(c: Cursor): void {
  c.pos += 1;
  while (c.pos < c.text.length) {
    const ch = c.text[c.pos];
    c.pos += 1;
    if (ch === "\n") c.line += 1;
    if (ch === "'") return;
  }
}

function skipArithmetic(c: Cursor): void {
  c.pos += 3;
  let depth = 2;
  while (c.pos < c.text.length && depth > 0) {
    const ch = c.text[c.pos];
    c.pos += 1;
    if (ch === "\n") c.line += 1;
    else if (ch === "(") depth += 1;
    else if (ch === ")") depth -= 1;
  }
}

function scanDollarParen(c: Cursor): void {
  if (c.text[c.pos + 2] === "(") {
    skipArithmetic(c);
    return;
  }
  c.pos += 2;
  scanCommands(c, ")");
}

function skipEscape(c: Cursor): void {
  if (c.text[c.pos + 1] === "\n") c.line += 1;
  c.pos += Math.min(2, c.text.length - c.pos);
}

function scanDoubleQuote(c: Cursor): void {
  c.pos += 1;
  while (c.pos < c.text.length) {
    const ch = c.text[c.pos];
    if (ch === "\\") {
      skipEscape(c);
      continue;
    }
    if (ch === '"') {
      c.pos += 1;
      return;
    }
    if (ch === "$" && c.text[c.pos + 1] === "(") {
      scanDollarParen(c);
      continue;
    }
    if (ch === "`") {
      c.pos += 1;
      scanCommands(c, "`");
      continue;
    }
    if (ch === "\n") c.line += 1;
    c.pos += 1;
  }
}

function readWord(c: Cursor): Word {
  let unquoted = "";
  let hasQuote = false;
  while (c.pos < c.text.length) {
    const ch = c.text[c.pos] ?? "";
    if (ch === "'") {
      hasQuote = true;
      skipSingleQuote(c);
    } else if (ch === '"') {
      hasQuote = true;
      scanDoubleQuote(c);
    } else if (ch === "$" && c.text[c.pos + 1] === "(") {
      scanDollarParen(c);
    } else if (ch === "`") {
      c.pos += 1;
      scanCommands(c, "`");
    } else if (ch === "\\") {
      hasQuote = true;
      skipEscape(c);
    } else if (/[\s;&|()<>]/.test(ch)) {
      break;
    } else {
      unquoted += ch;
      c.pos += 1;
    }
  }
  return { unquoted, hasQuote };
}

function checkWord(
  c: Cursor,
  word: Word,
  line: number,
  cmdPos: boolean,
): boolean {
  if (!cmdPos) return false;
  if (!word.hasQuote) {
    if (CONDITIONAL_WORDS.has(word.unquoted)) {
      addIssue(c, line, `uses conditional "${word.unquoted}"`);
      return true;
    }
    if (LOOP_WORDS.has(word.unquoted)) {
      addIssue(c, line, `uses loop "${word.unquoted}"`);
      return true;
    }
    if (CONTINUING_WORDS.has(word.unquoted)) return true;
  }
  return ENV_ASSIGN.test(word.unquoted);
}

function skipRedirect(c: Cursor): void {
  const ch = c.text[c.pos];
  c.pos += 1;
  const next = c.text[c.pos];
  if (next === ch || next === "&" || (ch === "<" && next === ">")) {
    c.pos += 1;
    if (ch === "<" && c.text[c.pos] === "-") c.pos += 1;
  }
}

function scanSeparatorOrOp(c: Cursor, cmdPos: boolean): boolean | undefined {
  const ch = c.text[c.pos] ?? "";
  const two = c.text.slice(c.pos, c.pos + 2);
  if (two === "&&" || two === "||") {
    addIssue(c, c.line, `uses conditional operator "${two}"`);
    c.pos += 2;
    return true;
  }
  if (ch === ";" || ch === "&" || ch === "|") {
    c.pos += two === ";;" || two === ";&" || two === "|&" ? 2 : 1;
    return true;
  }
  if (two === "((") {
    if (cmdPos) addIssue(c, c.line, 'uses conditional "(("');
    c.pos += 2;
    return false;
  }
  if (ch === "(" || ch === "{") {
    c.pos += 1;
    return true;
  }
  if (ch === ")" || ch === "}") {
    c.pos += 1;
    return false;
  }
  return undefined;
}

function scanNextToken(c: Cursor, cmdPos: boolean): boolean {
  const ch = c.text[c.pos] ?? "";
  if (ch === "\\" && c.text[c.pos + 1] === "\n") {
    c.pos += 2;
    c.line += 1;
    return cmdPos;
  }
  if (ch === "\n") {
    c.pos += 1;
    c.line += 1;
    return true;
  }
  if (ch === "#") {
    skipComment(c);
    return cmdPos;
  }
  const opNext = scanSeparatorOrOp(c, cmdPos);
  if (opNext !== undefined) return opNext;
  if (ch === "<" || ch === ">") {
    skipRedirect(c);
    return cmdPos;
  }
  const startLine = c.line;
  return checkWord(c, readWord(c), startLine, cmdPos);
}

function scanCommands(c: Cursor, stopAt?: string): void {
  let cmdPos = true;
  while (c.pos < c.text.length) {
    skipHorizontal(c);
    if (c.pos >= c.text.length) break;
    if (stopAt && c.text[c.pos] === stopAt) {
      c.pos += 1;
      return;
    }
    cmdPos = scanNextToken(c, cmdPos);
  }
}

/** Rejects conditionals and loops in one shell script text. */
export function scanShellSource(text: string): ShellIssue[] {
  const cursor: Cursor = { text, pos: 0, line: 1, issues: [] };
  scanCommands(cursor);
  return cursor.issues;
}

function isGitToplevel(dir: string): boolean {
  if (!fs.existsSync(path.join(dir, ".git"))) return false;
  // Do not compare dir textually against `git rev-parse --show-toplevel`:
  // on Windows, path-spelling differences (e.g. 8.3 short temp names)
  // make textual comparison unreliable, so the `.git` entry above plus a
  // successful rev-parse is enough to treat dir as the checkout root.
  const res = spawnSync("git", ["rev-parse", "--show-toplevel"], {
    windowsHide: true,
    cwd: dir,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
  return res.status === 0;
}

/** The `.sh` files under `root` the lint scans: the tracked ones in a checkout. */
export function trackedShellFiles(root: string): string[] {
  if (!fs.existsSync(root)) return [];
  if (isGitToplevel(root)) {
    const res = spawnSync("git", ["ls-files", "-z", "--", "*.sh"], {
      windowsHide: true,
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    if (res.status !== 0) return [];
    return res.stdout
      .split("\0")
      .filter(Boolean)
      .map((rel) => path.join(root, rel))
      .filter((file) => fs.existsSync(file))
      .sort();
  }
  return walkFiles(root, (file) => file.endsWith(".sh"));
}

/** Every conditional or loop found in tracked `.sh` files under `root`. */
export function shellLintProblems(root: string): string[] {
  const problems: string[] = [];
  for (const file of trackedShellFiles(root)) {
    const rel = hostOs().repoPath(path.relative(root, file));
    const text = fs.readFileSync(file, "utf8");
    for (const issue of scanShellSource(text)) {
      problems.push(
        `shell lint: ${rel}:${issue.line} ${issue.message}; .sh files only pass arguments`,
      );
    }
  }
  return problems;
}
