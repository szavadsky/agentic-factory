/** The preflight's public surface; its checks are split under `preflight/`. */

export {
  fallbackAliasFindings,
  PreflightError,
  sandboxFindings,
} from "./preflight/checks.js";
export {
  DEFAULT_MIN_TMP_FREE_BYTES,
  tmpHeadroom,
} from "../core/tmp-headroom.js";
export { acpxOptionFindings } from "./preflight/acpx-options.js";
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
} from "./preflight/pin.js";
export { preflight } from "./preflight/run.js";
export type { PreflightInput, PreflightResult } from "./preflight/types.js";
