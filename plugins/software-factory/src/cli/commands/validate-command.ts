/** `factory validate`: validate one file or outcome and report findings. */

import { logger } from "../../core/logger.js";
import type { CliDeps, ParsedArgs } from "../dispatch/types.js";
import { validateFile } from "./validate.js";

export async function validateCommand(
  parsed: ParsedArgs,
  deps: CliDeps,
): Promise<number> {
  const file = parsed.file ?? parsed.runConfig ?? parsed.policy;
  if (!file)
    throw new Error("validate requires a file path, --run-config or --policy");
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
  if (result.findings.length > 0) return 1;
  if (result.stepIndependent)
    logger.info(
      `${file}: no --step and no --acceptance: step-independent checks only`,
    );
  logger.info(`${file}: valid`);
  return 0;
}
