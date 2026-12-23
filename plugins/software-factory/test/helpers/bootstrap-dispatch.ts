import fs from "node:fs";
import path from "node:path";
import { dispatchAssignment } from "../../src/cli/commands/bootstrap-dispatch.js";
import { linkDir } from "./dir-link.js";
import { treeFile } from "../../scripts/tree-file.js";
import { writeStubExecutable } from "./stub-exe.js";
import { makeTmp } from "./tmp.js";
import { createTmpRepo, type TmpRepo } from "./tmp-repo.js";

const PACKAGE_ROOT = path.resolve(import.meta.dir, "../..");
export const DISPATCH_SH = treeFile("bootstrap/dispatch.sh");
const DISPATCH_ENTRY = path.join(PACKAGE_ROOT, "scripts/bootstrap-dispatch.ts");

export const AGENTD_OK = `
import fs from "node:fs";
const log = process.env.FACTORY_ARGV_LOG;
if (log) {
  const args = process.argv.slice(2);
  fs.writeFileSync(log, args.length ? args.map((a) => a + "\\n").join("") : "\\n");
}
fs.writeSync(1, '{"type":"step_start","sessionID":"ses_fake"}\\n');
fs.writeSync(1, '{"type":"tool_use"}\\n');
fs.writeSync(1, '{"type":"step_finish"}\\n');
fs.writeSync(1, '{"type":"text","part":{"text":"done here"}}\\n');
fs.writeSync(1, '{"type":"step_finish"}\\n');
process.exit(0);
`;

/** Records whether the slot lock file exists while the harness runs. */
export const AGENTD_SLOT_PROBE = `
import fs from "node:fs";
const held = fs.existsSync(process.env.FACTORY_SLOT_FILE ?? "");
fs.writeFileSync(process.env.FACTORY_PROBE, held ? "held\\n" : "free\\n");
process.exit(0);
`;

/** A harness that outlives any timeout. */
export const AGENTD_HANGS = `
setInterval(() => {}, 1000);
`;

export const AGENTD_RED = `
import fs from "node:fs";
fs.writeSync(1, '{"type":"step_start","sessionID":"ses_red"}\\n');
fs.writeSync(1, '{"type":"error","error":"boom one"}\\n');
fs.writeSync(1, '{"type":"error","error":"boom two"}\\n');
process.exit(3);
`;

/** A fake harness executable on PATH, so no real agent ever launches. */
export const FAKE_BIN = "fake-harness";

function fakeBinDir(script: string): string {
  const dir = makeTmp("factory-fakebin-");
  writeStubExecutable(dir, FAKE_BIN, script);
  return dir;
}

function seedRepo(): TmpRepo {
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
  fs.cpSync(
    path.join(PACKAGE_ROOT, "config"),
    path.join(repo.dir, "plugins/software-factory/config"),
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

function worktreeOf(repo: TmpRepo, name: string): string {
  return path.join(path.dirname(repo.dir), name.toLowerCase());
}

/** A unique assignment name so a stale worktree can never collide. */
let counter = 0;
function uniqueName(): string {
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
        PATH: `${s.fakeBin}${path.delimiter}${process.env.PATH}`,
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
