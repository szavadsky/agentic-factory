/** The config loader's public surface; the schemas, loaders and path resolution are split under `config/`. */

export {
  gitBackEndNames,
  packageRoot,
  repoConfigSchema,
} from "./config/repo-schema.js";
export { gitBackEndByName } from "./config/git-backend.js";
export { architectureSchema } from "./config/flow-schema.js";
export { pmSchema } from "./config/pm-schema.js";
export {
  processConfigSchema,
  processOverrideSchema,
  runConfigSchema,
} from "./config/run-schema.js";
export { DEFAULT_PARK_AMENDS } from "./config/limits-schema.js";
export {
  ROTATION_HOLDS,
  ROTATION_LAYERS,
  rotationPolicySchema,
} from "./config/rotation-policy-schema.js";
export {
  asLaunchTarget,
  ConfigError,
  configFilePaths,
  findLaunchRoot,
  hasFactoryConfig,
  isMultiRepoBackEnd,
  processFilePath,
  repoTarget,
  resolveLaunchTarget,
} from "./config/load.js";
export { resolveRepoManifest } from "./config/manifest.js";

export { loadConfigs, loadProcessConfig, loadRunConfig } from "./config/run.js";
export { loadLeaseConfigs } from "./config/lease.js";
export {
  repositoryId,
  resolveArtifactRoot,
  resolveGoalPaths,
  resolveRoots,
  resolveStopFile,
  toLimits,
} from "./config/paths.js";
export { resolveGoalRepos } from "./config/repos.js";
