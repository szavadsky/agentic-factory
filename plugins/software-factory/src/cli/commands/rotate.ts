/** `factory rotate`: list rotation dimensions, record yardsticks and dispatch subcommands. */

import path from "node:path";
import { logger } from "../../core/logger.js";
import {
  configFilePaths,
  findLaunchRoot,
  loadConfigs,
  resolveLaunchTarget,
  resolveRoots,
} from "../../kernel/config.js";
import { probeLegs } from "../../kernel/preflight.js";
import { ensureMultirepoFixture } from "../../kernel/rotation-fixture.js";
import { assertRotationWriteAllowed } from "../../kernel/rotation-guard.js";
import {
  renderRotationList,
  resolveRotationList,
} from "../../kernel/rotation-list.js";
import { proposeRotation } from "../../kernel/rotation-propose.js";
import {
  recordRotation,
  renderRotationRecord,
} from "../../kernel/rotation-record.js";
import type { RotationProposal } from "../../kernel/rotation-types.js";
import type { CliDeps, ParsedArgs } from "../dispatch/types.js";
import {
  createRealHarnesses,
  createRealModelCatalog,
  resolveHarnessBinaries,
} from "../harnesses.js";
import { renderRotation } from "./rotate-render.js";

const UNIMPLEMENTED_SUBCOMMANDS: ReadonlySet<string> = new Set();

async function rotateList(parsed: ParsedArgs, deps: CliDeps): Promise<number> {
  if (parsed.extra && parsed.extra.length > 0) {
    throw new Error(
      `unexpected positional argument "${parsed.extra[0]}" for rotate list`,
    );
  }
  if (!parsed.policy) throw new Error("rotate list requires --policy <path>");
  if (!parsed.runConfig) {
    throw new Error("rotate list requires --run-config <path>");
  }
  const report = await resolveRotationList({
    policyPath: parsed.policy,
    runConfigPath: parsed.runConfig,
    repo: parsed.repo,
    now: deps.now,
  });
  logger.info(renderRotationList(report));
  return 0;
}

function requireRotateFlags(
  parsed: ParsedArgs,
  sub: string,
): { policy: string; runConfig: string; journal: string } {
  if (parsed.extra && parsed.extra.length > 0) {
    throw new Error(
      `unexpected positional argument "${parsed.extra[0]}" for rotate ${sub}`,
    );
  }
  if (!parsed.policy) throw new Error(`rotate ${sub} requires --policy <path>`);
  if (!parsed.runConfig) {
    throw new Error(`rotate ${sub} requires --run-config <path>`);
  }
  if (!parsed.journal) {
    throw new Error(`rotate ${sub} requires --journal <path>`);
  }
  return {
    policy: parsed.policy,
    runConfig: parsed.runConfig,
    journal: parsed.journal,
  };
}

function proposalLine(proposal: RotationProposal): string {
  return `${proposal.dimensionId}: ${proposal.from} -> ${proposal.to}`;
}

async function rotatePropose(
  parsed: ParsedArgs,
  deps: CliDeps,
): Promise<number> {
  const flags = requireRotateFlags(parsed, "propose");
  const proposal = await proposeRotation({
    policyPath: flags.policy,
    runConfigPath: flags.runConfig,
    journalPath: flags.journal,
    now: deps.now,
  });
  logger.info(proposalLine(proposal));
  return 0;
}

/** Runs the pre-flight leg probe over the staged rendered config. */
async function probeRenderedLegs(
  stagedPath: string,
  parsed: ParsedArgs,
  deps: CliDeps,
): Promise<void> {
  const dir = path.dirname(stagedPath);
  const root =
    findLaunchRoot(dir) ??
    (parsed.repo
      ? (findLaunchRoot(parsed.repo) ?? path.resolve(parsed.repo))
      : undefined) ??
    process.cwd();
  const target = resolveLaunchTarget(root);
  const configs = loadConfigs(target, { runConfigPath: stagedPath });
  const files = configs.files ?? configFilePaths(target);
  const roots = resolveRoots(configs, target);
  const injected =
    deps.harnesses !== undefined || deps.harnessFactory !== undefined;
  const binaries =
    deps.binaries ??
    (injected ? undefined : resolveHarnessBinaries(configs.run.harnesses));
  const harnesses = deps.harnesses
    ? new Map(Object.entries(deps.harnesses))
    : injected
      ? new Map()
      : new Map(
          Object.entries(
            createRealHarnesses({
              sessionDir: roots.sessionsDir,
              recordsRoot: roots.recordsRoot,
              retention: configs.run.sessions.retention,
              harnesses: configs.run.harnesses,
              envAllowlist: configs.run.envAllowlist,
              sandbox: configs.run.sandbox,
            }),
          ),
        );
  const catalog =
    deps.modelCatalog ??
    (injected
      ? undefined
      : createRealModelCatalog(
          binaries,
          configs.run.envAllowlist,
          configs.run.sandbox,
          roots.recordsRoot,
        ));
  const { findings, warnings } = await probeLegs({
    configs,
    files,
    harnesses,
    ...(binaries ? { binaries } : {}),
    ...(catalog ? { catalog } : {}),
  });
  for (const w of warnings) {
    logger.warn(
      `leg probe warning: alias "${w.alias}" ${w.primary ? "primary" : "fallback"} leg ${w.leg}: ${w.message}`,
    );
  }
  if (findings.length > 0) {
    throw new Error(
      `rendered config failed the leg probe, nothing written:\n${findings
        .map((finding) => `${finding.file}: ${finding.key}: ${finding.message}`)
        .join("\n")}`,
    );
  }
}

async function rotateRender(
  parsed: ParsedArgs,
  deps: CliDeps,
): Promise<number> {
  const flags = requireRotateFlags(parsed, "render");
  if (!parsed.out) throw new Error("rotate render requires --out <path>");
  assertRotationWriteAllowed({
    repo: parsed.repo,
    runConfigPath: flags.runConfig,
    outPath: parsed.out,
  });
  const result = await renderRotation({
    policyPath: flags.policy,
    runConfigPath: flags.runConfig,
    journalPath: flags.journal,
    outPath: parsed.out,
    now: deps.now,
    priceSource: deps.priceSource,
    ...(parsed.probe
      ? { probe: (staged) => probeRenderedLegs(staged, parsed, deps) }
      : {}),
  });
  const note =
    result.proposal.layer === "launch"
      ? " (launch-layer change: pass the target with --repo; the config is unchanged)"
      : "";
  logger.info(
    `wrote ${result.outPath} extends ${result.base}: ${proposalLine(result.proposal)}${note}`,
  );
  return 0;
}

async function rotateRecord(
  parsed: ParsedArgs,
  deps: CliDeps,
): Promise<number> {
  if (parsed.extra && parsed.extra.length > 0) {
    throw new Error(
      `unexpected positional argument "${parsed.extra[0]}" for rotate record`,
    );
  }
  if (!parsed.policy) {
    throw new Error("rotate record requires --policy <path>");
  }
  if (!parsed.goal) throw new Error("rotate record requires --goal <name>");
  if (!parsed.launch) {
    throw new Error("rotate record requires --launch <runId>");
  }
  if (!parsed.journal) {
    throw new Error("rotate record requires --journal <path>");
  }
  if (!parsed.runConfig) {
    throw new Error("rotate record requires --run-config <path>");
  }
  assertRotationWriteAllowed({
    repo: parsed.repo,
    goal: parsed.goal,
    runConfigPath: parsed.runConfig,
  });
  const result = await recordRotation({
    policyPath: parsed.policy,
    repo: parsed.repo,
    goal: parsed.goal,
    launch: parsed.launch,
    journalPath: parsed.journal,
    runConfigPath: parsed.runConfig,
    now: deps.now,
  });
  logger.info(renderRotationRecord(result));
  return 0;
}

async function rotateFixture(parsed: ParsedArgs): Promise<number> {
  const [which, ...rest] = parsed.extra ?? [];
  if (which !== "multirepo") {
    throw new Error("rotate fixture requires the fixture name: multirepo");
  }
  if (rest.length > 0) {
    throw new Error(
      `unexpected positional argument "${rest[0]}" for rotate fixture`,
    );
  }
  if (!parsed.dir) throw new Error("rotate fixture requires --dir <path>");
  const report = await ensureMultirepoFixture({
    dir: parsed.dir,
    selfRepo: parsed.repo,
  });
  logger.info(
    report.changes.length === 0
      ? `fixture ${report.dir} is up to date`
      : report.changes.join("\n"),
  );
  return 0;
}

/** Handles `factory rotate <sub>`: `list`, `propose`, `render`, `record` and `fixture` are live; remaining subcommands report not implemented. */
export async function rotateCommand(
  parsed: ParsedArgs,
  deps: CliDeps,
): Promise<number> {
  const sub = parsed.file;
  if (!sub) {
    throw new Error(
      "rotate requires a subcommand: list, propose, render, record, fixture",
    );
  }
  if (sub === "list") return await rotateList(parsed, deps);
  if (sub === "propose") return await rotatePropose(parsed, deps);
  if (sub === "render") return await rotateRender(parsed, deps);
  if (sub === "record") return await rotateRecord(parsed, deps);
  if (sub === "fixture") return await rotateFixture(parsed);
  if (UNIMPLEMENTED_SUBCOMMANDS.has(sub)) {
    throw new Error(`rotate ${sub}: not implemented`);
  }
  throw new Error(`unknown rotate subcommand "${sub}"`);
}
