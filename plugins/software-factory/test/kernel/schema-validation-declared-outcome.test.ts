import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import path from "node:path";
import { removeTreeSync } from "../../src/core/fs-retry.js";
import { schemaCheck } from "../../src/schema-check.js";
import { makeTmp, writeTmpFile } from "../helpers/tmp.js";

const PACKAGE_ROOT = path.join(import.meta.dir, "..", "..");
const RECORD = "artifacts/demo/records/00001-i1-qa-r1";

let root: string;

const write = (rel: string, content: string): void =>
  writeTmpFile(root, rel, content);
const factory = (rel: string): string => path.join(root, ".factory", rel);

beforeEach(() => {
  root = makeTmp("schema-validation-declared-");
  write(".factory/repo.yaml", "baseBranch: main\n");
  write(".factory/run.yaml", "aliases: {}\n");
  write(`.factory/${RECORD}/started.yaml`, "outcomePath: verdicts/qa.yaml\n");
});

afterEach(() => {
  removeTreeSync(root);
});

async function run(): Promise<{ code: number; output: string }> {
  const result = await schemaCheck({
    packageRoot: PACKAGE_ROOT,
    artifactRoot: root,
    treeRoot: undefined,
    runConfig: undefined,
  });
  return {
    code: result.code,
    output: [...result.out, ...result.err].join("\n"),
  };
}

describe("schema validation of a declared outcome path", () => {
  it("accepts a valid outcome outside outcome/ that started.yaml declares", async () => {
    write(
      `.factory/${RECORD}/verdicts/qa.yaml`,
      "version: 2\nending:\n  ending: integrate\nsummary: landed\n",
    );
    const result = await run();
    expect(result.output).not.toContain("verdicts/qa.yaml");
    expect(result.code).toBe(0);
  });

  it.skipIf(process.platform === "win32")(
    "fails an invalid versioned outcome and names the file",
    async () => {
      write(
        `.factory/${RECORD}/verdicts/qa.yaml`,
        "version: 2\nstatus: shipped\n",
      );
      const result = await run();
      expect(result.code).toBe(1);
      expect(result.output).toContain(factory(`${RECORD}/verdicts/qa.yaml`));
    },
  );

  it.skipIf(process.platform === "win32")(
    "counts an unversioned legacy outcome without judging it",
    async () => {
      write(
        `.factory/${RECORD}/verdicts/qa.yaml`,
        "status: done\nsummary: legacy\nconcerns:\n  - kind: debt\n    calibration: fyi\n    text: old note\n",
      );
      const result = await run();
      expect(result.code).toBe(0);
      expect(result.output).toContain(
        "1 legacy unversioned outcome file(s) skipped (not judged)",
      );
    },
  );
});
