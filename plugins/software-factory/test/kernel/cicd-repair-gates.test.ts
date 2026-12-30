import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { removeTreeSync } from "../../src/core/fs-retry.js";
import { skipListPath } from "../../src/kernel/cicd-skip.js";
import { runGates } from "../../src/kernel/gates.js";
import { makeTmp } from "../helpers/tmp.js";
import { runtimeWith } from "./helpers.js";

const SKIP_MODULE = path.resolve(
  import.meta.dir,
  "../../src/kernel/cicd-skip.ts",
);
const TEST = "test/widget.test.ts";

describe("a repair task's gates", () => {
  it.skipIf(process.platform === "win32")(
    "run the tests the repair owns while other tasks' gates still skip them",
    async () => {
      const root = makeTmp("cicd-repair-gates-");
      try {
        fs.writeFileSync(
          skipListPath(root),
          JSON.stringify([
            {
              tests: [TEST],
              cause: "flaky",
              concernSeq: 1,
              repairSlug: "cicd-repair-1",
            },
          ]),
        );
        // Green only when the gate's runner would leave the test out: a red test stays red for its repair.
        const gate = {
          id: "unit",
          command: `bun -e 'import { skippedTestFiles } from "${SKIP_MODULE}"; process.exit(skippedTestFiles(process.env).includes("${TEST}") ? 0 : 1)'`,
        };
        const runtime = runtimeWith(root, [gate]);

        const [other] = await runGates(runtime, root, { owner: "dev-1" });
        const [repair] = await runGates(runtime, root, {
          owner: "cicd-repair-1",
        });
        const [goal] = await runGates(runtime, root);

        expect([other!.ok, repair!.ok, goal!.ok]).toEqual([true, false, true]);
      } finally {
        removeTreeSync(root);
      }
    },
  );
});
