import { describe, expect, it } from "bun:test";
import { omitSkipped } from "../../src/core/test-suites.js";

describe("omitSkipped", () => {
  it("drops a file whose repo-relative path ends with a skipped entry and keeps the rest", () => {
    const pkg = "/repo/plugins/software-factory";
    expect(
      omitSkipped(
        ["./test/a.test.ts", "./test/b.test.ts", "./test/xa.test.ts"],
        ["plugins/software-factory/test/a.test.ts"],
        pkg,
      ),
    ).toEqual(["./test/b.test.ts", "./test/xa.test.ts"]);
  });

  it("keeps everything on an empty skip list", () => {
    expect(omitSkipped(["./test/a.test.ts"], [], "/repo")).toEqual([
      "./test/a.test.ts",
    ]);
  });
});
