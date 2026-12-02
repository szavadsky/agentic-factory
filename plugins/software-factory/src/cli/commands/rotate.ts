/** `factory rotate`: list rotation dimensions, record yardsticks and dispatch subcommands. */

import { logger } from "../../core/logger.js";
import { ensureMultirepoFixture } from "../../kernel/rotation-fixture.js";
import {
  renderRotationList,
  resolveRotationList,
} from "../../kernel/rotation-list.js";
import {
  recordRotation,
  renderRotationRecord,
} from "../../kernel/rotation-record.js";
import type { CliDeps, ParsedArgs } from "../dispatch/types.js";

const UNIMPLEMENTED_SUBCOMMANDS = new Set(["propose", "render"]);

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

/** Handles `factory rotate <sub>`: `list`, `record` and `fixture` are live; remaining subcommands report not implemented. */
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
  if (sub === "record") return await rotateRecord(parsed, deps);
  if (sub === "fixture") return await rotateFixture(parsed);
  if (UNIMPLEMENTED_SUBCOMMANDS.has(sub)) {
    throw new Error(`rotate ${sub}: not implemented`);
  }
  throw new Error(`unknown rotate subcommand "${sub}"`);
}
