import { describe, expect, it } from "bun:test";
import yaml from "yaml";
import { workflowProblems } from "../../scripts/ci-workflow-lint.js";
import { treeFile } from "../../scripts/tree-file.js";

describe("CI workflow", () => {
  it("rejects a job that runs no gate command or references a missing script", () => {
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
      'job "idle" does not run a recognized gate command',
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

  it("accepts direct package gate commands in the package checkout", () => {
    const parsed = yaml.parse(`
jobs:
  ci:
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
      - uses: actions/checkout@v4
      - run: actionlint
      - run: sudo apt-get install -y bubblewrap
      - run: command -v bwrap
      - run: |
          cd plugins/software-factory && bun install
          bun run typecheck
      - working-directory: plugins/software-factory
        run: |
          bun run typecheck
          bun run format
          bun run lint
          bun run schema-validation
  test:
    needs: ci
    runs-on: ubuntu-latest
    steps:
      - run: cd plugins/software-factory && bun run test:gate
`);
    expect(workflowProblems(parsed, treeFile)).toEqual([]);
  });

  it("rejects non-gate package scripts and direct gates outside the package", () => {
    const parsed = yaml.parse(`
jobs:
  ci:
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
      - uses: actions/checkout@v4
      - run: actionlint
      - run: sudo apt-get install -y bubblewrap
      - run: command -v bwrap
      - working-directory: plugins/software-factory
        run: bun run bogus
      - working-directory: plugins/software-factory
        run: cd ../.. && bun run lint
  outside:
    needs: ci
    runs-on: ubuntu-latest
    steps:
      - run: bun run typecheck
`);
    expect(workflowProblems(parsed, treeFile)).toEqual([
      'job "ci" does not run a recognized gate command',
      'job "outside" does not run a recognized gate command',
    ]);
  });
});
