/** The preflight's public surface; its checks are split under `preflight/`. */

export {
  DEFAULT_MIN_TMP_FREE_BYTES,
  fallbackAliasFindings,
  PreflightError,
  sameRepoMultiRepoFindings,
  sandboxFindings,
  tmpHeadroom,
} from "./preflight/checks.js";
export { acpxOptionFindings } from "./preflight/config.js";
export { probeLegs } from "./preflight/legs.js";
export {
  findingWarning,
  launchBinaries,
  nonModelFindings,
  promptWarning,
  splitLaunchFindings,
} from "./preflight/non-model.js";
// The pin gate judges a launch's build, not a config; it lives with the checks.
export {
  isSelfBuildRepo,
  pinBuildOf,
  pinFinding,
  redPromotionWarning,
  unpromotedBuildFinding,
} from "./preflight/pin.js";
export { preflight } from "./preflight/run.js";
export type { PreflightInput, PreflightResult } from "./preflight/types.js";
