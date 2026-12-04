import { describe, expect, it } from "bun:test";
import yaml from "yaml";
import { workflowProblems } from "../../scripts/ci-workflow-lint.js";
import { treeFile } from "../helpers/run-configs.js";

describe("CI workflow", () => {
  it("rejects a job that runs no gate script or references a missing script", () => {
    const parsed = yaml.parse(`
jobs:
  lint:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: actionlint
      - run: plugins/software-factory/scripts/missing-gate.sh
  idle:
    needs: lint
    runs-on: ubuntu-latest
    strategy:
      matrix:
        include:
          - os: ubuntu-latest
            bwrap: true
          - os: ubuntu-latest
            bwrap: false
          - os: macos-latest
            bwrap: false
    steps:
      - run: echo "bubblewrap command -v bwrap not a gate"
`);
    expect(workflowProblems(parsed, treeFile)).toEqual([
      'job "lint" references missing script "plugins/software-factory/scripts/missing-gate.sh"',
      'job "idle" does not run an existing gate script',
    ]);
  });

  it("rejects unknown gates.sh gate ids, misplaced actionlint, and incomplete matrices", () => {
    const parsed = yaml.parse(`
jobs:
  ci:
    runs-on: ubuntu-latest
    strategy:
      matrix:
        include:
          - os: ubuntu-latest
            bwrap: true
    steps:
      - uses: actions/checkout@v4
      - run: plugins/software-factory/scripts/gates.sh plugins/software-factory bogus
      - run: actionlint
`);
    expect(workflowProblems(parsed, treeFile)).toEqual([
      'initial job "ci" must run actionlint as its first CI step',
      "matrix is missing Linux without bwrap leg",
      "matrix is missing macOS leg",
      "matrix job does not install bwrap for the bwrap leg",
      'job "ci" invokes plugins/software-factory/scripts/gates.sh with unknown gate "bogus"',
    ]);
  });
});
