import { describe, expect, it } from "bun:test";
import { parseJsonLine, parseJsonLines } from "../src/core/json.js";

describe("parseJsonLine", () => {
  it("parses a trimmed JSON value", () => {
    expect(parseJsonLine('  {"a":1}  ')).toEqual({ a: 1 });
    expect(parseJsonLine("[1,2]")).toEqual([1, 2]);
    expect(parseJsonLine("42")).toBe(42);
    expect(parseJsonLine('"x"')).toBe("x");
    expect(parseJsonLine("null")).toBeNull();
  });

  it("returns undefined for blank and malformed lines", () => {
    expect(parseJsonLine("")).toBeUndefined();
    expect(parseJsonLine("   ")).toBeUndefined();
    expect(parseJsonLine("{not json")).toBeUndefined();
    expect(parseJsonLine("undefined")).toBeUndefined();
  });
});

describe("parseJsonLines", () => {
  it("keeps every parseable line in order, skipping the rest", () => {
    const text = '{"a":1}\r\n\nnot json\n[2]\n  \nnull\n{"b":2}';
    expect(parseJsonLines(text)).toEqual([{ a: 1 }, [2], null, { b: 2 }]);
  });

  it("returns an empty list for blank or unparseable text", () => {
    expect(parseJsonLines("")).toEqual([]);
    expect(parseJsonLines("\n  \nnope")).toEqual([]);
  });
});
