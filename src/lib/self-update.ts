export {
  DEFAULT_FETCH_TIMEOUT_MS,
  DEFAULT_REGISTRY_URL,
  DEFAULT_UPDATE_CHECK_TTL_MS,
  LOCAL_CHECKOUT_UPDATE_HINT,
  PACKAGE_NAME,
  type ApplySelfUpdateOptions,
  type ApplyUpdateResult,
  type ApplyUpdateStatus,
  type CheckForUpdateOptions,
  type DetectInstallMethodOptions,
  type FetchResponseLike,
  type InstallMethod,
  type PackageManagerCommand,
  type SubprocessRequest,
  type SubprocessResult,
  type SubprocessRunner,
  type UpdateCheckResult,
  type UpdateFetchLike,
  type UpdateProgressEvent,
  type UpdateStage,
} from "./update/types.js";
export {
  compareVersions,
  isSemverVersion,
  normalizeVersionString,
  parseSemver,
} from "./update/semver.js";
export {
  detectInstallMethod,
  readInstalledVersion,
  resolveUpdatedBatonBinary,
} from "./update/detect-install.js";
export {
  checkForUpdate,
  resolveRegistryUrl,
  resolveUpdateProxyEnv,
  updateCheckCachePath,
} from "./update/registry-check.js";
export {
  applySelfUpdate,
  defaultSubprocessRunner,
  resolvePackageManagerCommand,
} from "./update/apply-update.js";
