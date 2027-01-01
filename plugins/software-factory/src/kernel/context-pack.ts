/** The context pack's public surface; its appenders and renderers are split under `context-pack/`. */

export { attachInfraToPack } from "./context-pack/attach-infra.js";
export { readyAging } from "./context-pack/aging.js";
export { debtRegisterLine } from "./context-pack/append.js";
export { goalDebtRecords, recordsForAudience } from "./context-pack/debt.js";
export { upscopeEscalation } from "./context-pack/escalation.js";
export { funnelSections } from "./context-pack/funnel.js";
export {
  codeMapRoots,
  isTestPath,
  shallowCodeMap,
} from "./context-pack/code-map.js";
export {
  forwardedConcerns,
  heldByConcern,
  openConcernIds,
  openConcerns,
  partitionConcerns,
} from "./context-pack/misc.js";
export {
  formatOpenConcern,
  formatPlanFinding,
  numberedPlanFindings,
} from "./context-pack/plan-findings.js";
export {
  assessmentRelPath,
  contextDataRelPath,
  contextPackRelPath,
  epicContextDataRelPath,
  epicContextPackRelPath,
  epicSummaryRelPath,
  PACK_SECTION_SUMMARY_MAX,
  renderContextData,
  renderContextPack,
  summaryRelPath,
} from "./context-pack/render.js";
export { PACK_SECTIONS } from "./context-pack/sections.js";
export type {
  ConcernAudience,
  ContextPackInput,
  EpicSummaryRef,
  IntentChange,
  PlanCheckPack,
  PlanReviewPack,
  SpikeFinding,
} from "./context-pack/types.js";
