/**
 * The flow-context facade: turn targeting, step resolution, front class,
 * record facts, sessions and prompt variables for one turn. The modules under
 * `flow-context-*.ts` own the bodies; importers keep using this path.
 */

export {
  escalateFrontClassToBigger,
  FrontClassError,
  frontTarget,
  readFrontClass,
} from "./flow-context-front.js";
export {
  firstBase,
  revisionBase,
} from "./flow-context-history.js";
export {
  compactSession,
  followUpResume,
  followUpSession,
  priorStepCommit,
  resumeNote,
  settlerSession,
  trivialResumeSession,
} from "./flow-context-sessions.js";
export {
  alternatePosition,
  checksDue,
  findStep,
  flowOf,
  followUpAllowsReuse,
  isFixTurn,
  isRelaunchStep,
  isTrivialImplementTurn,
  relaunchesDeNovo,
  relaunchRemedy,
  stepLaunchTotal,
  stepTarget,
} from "./flow-context-step.js";
export {
  admittedTarget,
  architectureTarget,
  boundaryTarget,
  noLiveTierCause,
  resolveTurn,
  subarchitectTarget,
  tierIdentity,
  tierPoolKey,
} from "./flow-context-targets.js";
export { promptVars } from "./flow-context-vars.js";
export type { FrontClass, TurnTarget } from "./flow-types.js";
export { classSchema } from "./flow-types.js";
export { resumeBlocker } from "./sessions.js";
export {
  latchFailedTier,
  settleTierProbe,
  takeTierCall,
  tierFailed,
  tierLatchState,
  tierProbeOutcome,
} from "./tier-latch.js";
