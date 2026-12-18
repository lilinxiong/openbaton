export {
  findLocalRepo,
  normalizeGitRemoteUrl,
  type FindLocalRepoOptions,
  type NormalizedGitRemote,
} from "./git/repo-discovery.js";
export {
  countPatchPlusMinus,
  isPureMoveFile,
  parseUnifiedDiff,
} from "./git/diff-parser.js";
export {
  ensureCommitsInBareRepo,
  type EnsureCommitsInBareRepoOptions,
  type EnsureCommitsInBareRepoResult,
} from "./git/bare-fetch.js";
export {
  collectLocalGitDiff,
  type CollectLocalGitDiffOptions,
  type CollectLocalGitDiffResult,
} from "./git/local-diff.js";
export {
  inspectLocalRepoAlignment,
  pullRebaseLocalBranch,
  type InspectLocalRepoAlignmentOptions,
  type PullRebaseLocalBranchOptions,
  type PullRebaseLocalBranchResult,
} from "./git/repo-sync.js";
