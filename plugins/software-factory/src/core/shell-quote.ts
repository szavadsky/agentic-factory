/**
 * POSIX shell word quoting and command parsing shared by every shell command
 * string the factory builds. Gate commands run through POSIX sh on every
 * platform (Git for Windows' sh.exe on Windows), so shell-quote's POSIX rules
 * apply uniformly and backslashes in Windows paths survive quoting intact.
 */
import { parse, quote, type ParseEntry } from "shell-quote";

export type { ParseEntry } from "shell-quote";

/** Quotes one shell word; safe words stay unchanged and backslashes survive. */
export function shellQuote(word: string): string {
  return quote([word]);
}

/** Parses a shell command into literal words, operators and comments. */
export function shellTokens(command: string): ParseEntry[] {
  return parse(command);
}
