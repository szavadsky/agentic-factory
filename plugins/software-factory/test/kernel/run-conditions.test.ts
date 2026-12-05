import { describe, expect, it } from "bun:test";
import {
  isTestRunConditions,
  parseGateRunConditions,
} from "../../src/kernel/run-conditions.js";

function messageOf(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error("expected to throw");
}

describe("parseGateRunConditions", () => {
  it("parses a valid sidecar", () => {
    expect(
      parseGateRunConditions('{"cache":"hit","workers":4,"suite":"fast"}'),
    ).toEqual({ cache: "hit", workers: 4, suite: "fast" });
  });

  it("accepts null workers and suite", () => {
    expect(
      parseGateRunConditions('{"cache":"unknown","workers":null,"suite":null}'),
    ).toEqual({ cache: "unknown", workers: null, suite: null });
  });

  it("ignores extra fields", () => {
    expect(
      parseGateRunConditions(
        '{"cache":"miss","workers":2,"suite":"a","extra":1}',
      ),
    ).toEqual({ cache: "miss", workers: 2, suite: "a" });
  });

  it("pins the not-JSON message", () => {
    const text = "{";
    let jsonMessage = "";
    try {
      JSON.parse(text);
    } catch (error) {
      jsonMessage = (error as Error).message;
    }
    expect(messageOf(() => parseGateRunConditions(text))).toBe(
      `run conditions are not JSON: ${jsonMessage}`,
    );
  });

  it("pins the not-an-object message", () => {
    for (const text of ["null", "[]", '"x"', "42"]) {
      expect(messageOf(() => parseGateRunConditions(text))).toBe(
        "run conditions are not an object",
      );
    }
  });

  it("pins the cache message", () => {
    expect(
      messageOf(() =>
        parseGateRunConditions('{"cache":"bad","workers":1,"suite":"a"}'),
      ),
    ).toBe('run conditions cache must be hit, miss or unknown, got "bad"');
  });

  it("pins the workers message", () => {
    expect(
      messageOf(() =>
        parseGateRunConditions('{"cache":"hit","workers":0,"suite":"a"}'),
      ),
    ).toBe("run conditions workers must be a positive integer or null, got 0");
  });

  it("pins the suite message", () => {
    expect(
      messageOf(() =>
        parseGateRunConditions('{"cache":"hit","workers":1,"suite":1}'),
      ),
    ).toBe("run conditions suite must be a string or null, got 1");
  });

  it("reports a missing cache as undefined", () => {
    expect(
      messageOf(() => parseGateRunConditions('{"workers":1,"suite":"a"}')),
    ).toBe("run conditions cache must be hit, miss or unknown, got undefined");
  });

  it("reports the first failing field in cache, workers, suite order", () => {
    expect(
      messageOf(() =>
        parseGateRunConditions('{"cache":"bad","workers":0,"suite":1}'),
      ),
    ).toBe('run conditions cache must be hit, miss or unknown, got "bad"');
    expect(
      messageOf(() =>
        parseGateRunConditions('{"cache":"hit","workers":0,"suite":1}'),
      ),
    ).toBe("run conditions workers must be a positive integer or null, got 0");
    expect(messageOf(() => parseGateRunConditions("{}"))).toBe(
      "run conditions cache must be hit, miss or unknown, got undefined",
    );
  });

  it("rejects non-integer, non-positive and unsafe workers", () => {
    for (const workers of [
      "-1",
      "1.5",
      '"1"',
      "true",
      "{}",
      "[]",
      "9007199254740992",
    ]) {
      const text = `{"cache":"hit","workers":${workers},"suite":"a"}`;
      expect(messageOf(() => parseGateRunConditions(text))).toBe(
        `run conditions workers must be a positive integer or null, got ${workers}`,
      );
    }
  });

  it("rejects a non-string non-null suite", () => {
    for (const suite of ["0", "true", "{}", "[]"]) {
      const text = `{"cache":"hit","workers":1,"suite":${suite}}`;
      expect(messageOf(() => parseGateRunConditions(text))).toBe(
        `run conditions suite must be a string or null, got ${suite}`,
      );
    }
  });
});

describe("isTestRunConditions", () => {
  it("accepts a full recorded map", () => {
    expect(
      isTestRunConditions({
        cache: "hit",
        workers: 4,
        suite: "fast",
        fileCount: 3,
      }),
    ).toBe(true);
  });

  it("accepts null workers and suite with zero files", () => {
    expect(
      isTestRunConditions({
        cache: "unknown",
        workers: null,
        suite: null,
        fileCount: 0,
      }),
    ).toBe(true);
  });

  it("ignores extra fields", () => {
    expect(
      isTestRunConditions({
        cache: "hit",
        workers: 1,
        suite: "a",
        fileCount: 1,
        extra: 1,
      }),
    ).toBe(true);
  });

  it("rejects a bad cache", () => {
    for (const cache of ["bad", null, undefined, 1, 0]) {
      expect(
        isTestRunConditions({ cache, workers: 1, suite: "a", fileCount: 1 }),
      ).toBe(false);
    }
    expect(isTestRunConditions({ workers: 1, suite: "a", fileCount: 1 })).toBe(
      false,
    );
  });

  it("rejects a bad workers value", () => {
    for (const workers of [
      0,
      -1,
      1.5,
      "1",
      true,
      {},
      [],
      undefined,
      2 ** 53,
      NaN,
      Infinity,
    ]) {
      expect(
        isTestRunConditions({
          cache: "hit",
          workers,
          suite: "a",
          fileCount: 1,
        }),
      ).toBe(false);
    }
    expect(
      isTestRunConditions({ cache: "hit", suite: "a", fileCount: 1 }),
    ).toBe(false);
  });

  it("rejects a bad suite", () => {
    for (const suite of [1, 0, true, {}, [], undefined]) {
      expect(
        isTestRunConditions({ cache: "hit", workers: 1, suite, fileCount: 1 }),
      ).toBe(false);
    }
    expect(
      isTestRunConditions({ cache: "hit", workers: 1, fileCount: 1 }),
    ).toBe(false);
  });

  it("rejects a bad fileCount", () => {
    for (const fileCount of [
      -1,
      1.5,
      "1",
      null,
      undefined,
      true,
      {},
      [],
      2 ** 53,
      NaN,
      Infinity,
    ]) {
      expect(
        isTestRunConditions({
          cache: "hit",
          workers: 1,
          suite: "a",
          fileCount,
        }),
      ).toBe(false);
    }
    expect(isTestRunConditions({ cache: "hit", workers: 1, suite: "a" })).toBe(
      false,
    );
  });

  it("rejects non-objects", () => {
    for (const value of [null, undefined, "x", 42, []]) {
      expect(isTestRunConditions(value)).toBe(false);
    }
  });
});
