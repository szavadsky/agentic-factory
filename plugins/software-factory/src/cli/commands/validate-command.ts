/** `factory validate`: validate each named file or outcome and report findings. */

import { logger } from "../../core/logger.js";
import type { CliDeps, ParsedArgs } from "../dispatch/types.js";
import { validateFile } from "./validate.js";

export async function validateCommand(
  parsed: ParsedArgs,
  deps: CliDeps,
): Promise<number> {
  const config = parsed.runConfig ?? parsed.policy;
  const files = parsed.file
    ? [parsed.file, ...(parsed.extra ?? [])]
    : config
      ? [config]
      : [];
  if (files.length === 0)
    throw new Error("validate requires a file path, --run-config or --policy");
  let exit = 0;
  for (const file of files) {
    // One unreadable or unknown file must not hide the findings of the rest.
    try {
      if (await reportFile(file, parsed, deps)) continue;
    } catch (err) {
      logger.error(`Error: ${(err as Error).message}`);
    }
    if (files.length > 1) logger.error(`${file}: invalid`);
    exit = 1;
  }
  return exit;
}

/** Prints one file's warnings and findings; true when it has no finding. */
async function reportFile(
  file: string,
  parsed: ParsedArgs,
  deps: CliDeps,
): Promise<boolean> {
  const result = await validateFile(file, {
    step: parsed.step,
    acceptance: parsed.acceptance,
    repo: parsed.repo,
    runConfig: parsed.runConfig,
    policy: parsed.policy,
    priceSource: deps.priceSource,
    offline: parsed.offline,
  });
  for (const warning of result.warnings ?? []) logger.warn(warning);
  for (const advisory of result.advisories ?? []) {
    logger.warn(`advisory: ${advisory}`);
  }
  for (const finding of result.findings) logger.error(finding);
  if (result.findings.length > 0) return false;
  if (result.stepIndependent)
    logger.info(
      `${file}: no --step and no --acceptance: step-independent checks only`,
    );
  logger.info(`${file}: valid`);
  return true;
}
