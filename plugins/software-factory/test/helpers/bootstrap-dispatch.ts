import fs from "node:fs";
import path from "node:path";
import { dispatchAssignment } from "../../src/cli/commands/bootstrap-dispatch.js";
import { linkDir } from "./dir-link.js";
import { treeFile } from "./run-configs.js";
import { makeTmp } from "./tmp.js";
import { createTmpRepo, type TmpRepo } from "./tmp-repo.js";

export const PACKAGE_ROOT = path.resolve(import.meta.dir, "../..");
export const DISPATCH_SH = treeFile("bootstrap/dispatch.sh");
export const DISPATCH_ENTRY = path.join(
  PACKAGE_ROOT,
  "scripts/bootstrap-dispatch.ts",
);

export const AGENTD_OK = `#!/bin/sh
if [ -n "$FACTORY_ARGV_LOG" ]; then
  printf '%s\n' "$@" > "$FACTORY_ARGV_LOG"
fi
printf '%s\n' '{"type":"step_start","sessionID":"ses_fake"}'
printf '%s\n' '{"type":"tool_use"}'
printf '%s\n' '{"type":"step_finish"}'
printf '%s\n' '{"type":"text","part":{"text":"done here"}}'
printf '%s\n' '{"type":"step_finish"}'
exit 0
`;

/** Records whether the slot lock file exists while the harness runs. */
export const AGENTD_SLOT_PROBE = `#!/bin/sh
if [ -e "$FACTORY_SLOT_FILE" ]; then echo held > "$FACTORY_PROBE"; else echo free > "$FACTORY_PROBE"; fi
exit 0
`;

/** A harness that outlives any timeout. */
export const AGENTD_HANGS = `#!/bin/sh
exec sleep 30
`;

export const AGENTD_RED = `#!/bin/sh
printf '%s\n' '{"type":"step_start","sessionID":"ses_red"}'
printf '%s\n' '{"type":"error","error":"boom one"}'
printf '%s\n' '{"type":"error","error":"boom two"}'
exit 3
`;

/** A fake harness executable on PATH, so no real agent ever launches. */
export const FAKE_BIN = "fake-harness";

export function fakeBinDir(script: string): string {
  const dir = makeTmp("factory-fakebin-");
  fs.writeFileSync(path.join(dir, FAKE_BIN), script, "utf8");
  fs.chmodSync(path.join(dir, FAKE_BIN), 0o755);
  return dir;
}

export function seedRepo(): TmpRepo {
  const repo = createTmpRepo();
  repo.writeFile(".gitignore", "node_modules\n");
  repo.writeFile(
    "plugins/software-factory/package.json",
    `${JSON.stringify({ name: "fake", private: true, type: "module" }, null, 2)}\n`,
  );
  repo.writeFile(
    "plugins/software-factory/scripts/bootstrap-dispatch.ts",
    fs.readFileSync(DISPATCH_ENTRY, "utf8"),
  );
  fs.cpSync(
    path.join(PACKAGE_ROOT, "src"),
    path.join(repo.dir, "plugins/software-factory/src"),
    { recursive: true },
  );
  fs.cpSync(
    path.join(PACKAGE_ROOT, "prompts"),
    path.join(repo.dir, "plugins/software-factory/prompts"),
    { recursive: true },
  );
  fs.cpSync(
    path.join(PACKAGE_ROOT, "schemas"),
    path.join(repo.dir, "plugins/software-factory/schemas"),
    { recursive: true },
  );
  repo.writeFile(
    "bootstrap/dispatch.sh",
    fs.readFileSync(DISPATCH_SH as string, "utf8"),
  );
  repo.commit("seed");
  linkDir(
    path.join(PACKAGE_ROOT, "node_modules"),
    path.join(repo.dir, "plugins/software-factory/node_modules"),
  );
  repo.createBranch("factory-v3");
  return repo;
}

export function worktreeOf(repo: TmpRepo, name: string): string {
  return path.join(path.dirname(repo.dir), name.toLowerCase());
}

/** A unique assignment name so a stale worktree can never collide. */
let counter = 0;
export function uniqueName(): string {
  counter += 1;
  return `unique${process.pid}${counter.toString(36)}`;
}

export interface RunSetup {
  repo: TmpRepo;
  fakeBin: string;
  root: string;
  name: string;
  wt: string;
}

export function setup(script: string): RunSetup {
  const repo = seedRepo();
  const fakeBin = fakeBinDir(script);
  const root = makeTmp("factory-dispatch-");
  const name = uniqueName();
  return { repo, fakeBin, root, name, wt: worktreeOf(repo, name) };
}

export function cleanupRun(s: RunSetup): void {
  fs.rmSync(s.wt, { recursive: true, force: true });
  s.repo.cleanup();
  fs.rmSync(s.fakeBin, { recursive: true, force: true });
  fs.rmSync(s.root, { recursive: true, force: true });
}

/** Runs one assignment, capturing the printed summary lines. */
export async function runIt(
  s: RunSetup,
  lines: string[],
  opts: { model?: string; extraEnv?: NodeJS.ProcessEnv } = {},
): Promise<number> {
  const log = console.log;
  console.log = (msg: string) => lines.push(msg);
  try {
    return await dispatchAssignment({
      root: s.repo.dir,
      name: s.name,
      ...(opts.model ? { model: opts.model } : {}),
      env: {
        ...process.env,
        PATH: `${s.fakeBin}:${process.env.PATH}`,
        FACTORY_BOOTSTRAP_RUNS: path.join(s.root, "logs"),
        FACTORY_SLOT_DIR: path.join(s.root, "slots"),
        FACTORY_DISPATCH_BIN: path.join(s.fakeBin, FAKE_BIN),
        FACTORY_DISPATCH_TIMEOUT: "30s",
        ...opts.extraEnv,
      },
    });
  } finally {
    console.log = log;
  }
}
