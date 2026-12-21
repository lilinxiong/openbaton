---
name: openbaton-pr
description: Push a feature/fix branch, run OpenBaton pre-PR checks, open a labeled GitHub Pull Request targeting main, and optionally watch CI and merge. Use when the user asks to push a branch, create a PR, label a PR, or merge a PR in this repository. Do not use for bumping versions, tagging, or publishing npm/GitHub releases (use openbaton-release for that).
---

# OpenBaton Pull Request Workflow

Create, label, verify, and optionally merge a GitHub Pull Request for OpenBaton.
Keep PR creation separate from release tagging/publishing (`openbaton-release`).

## Preconditions

1. Confirm `cwd` is the OpenBaton repository root (`package.json` name is `@zhouliuya/openbaton`).
2. Confirm GitHub CLI auth is active: `gh auth status`.
3. Confirm the current branch is **not** `main` (if on `main`, create a feature/fix branch first before committing or pushing).
4. Confirm the working tree is clean (all intended changes are committed, and no untracked scratch files remain).

## 1. Local Verification Gate

Before pushing or opening the PR, run and confirm all three pass:

```bash
bun run check
bun run test
bun run build
```

If any check fails, stop and fix it before pushing.

## 2. Determine PR Title and Label

Use a Conventional Commits title prefix (`feat:`, `fix:`, `docs:`, `chore:`, etc.) so both changelog readers and `.github/scripts/pr-labeler.cjs` classify it consistently.

**Always apply the matching GitHub type label explicitly** via `--label` (do not rely solely on the `PR Labeler` workflow):

| Title / change type | Required GitHub label |
| :--- | :--- |
| `feat`, `feature`, `perf` | `enhancement` |
| `fix`, `bugfix`, `hotfix` | `bug` |
| `docs`, `doc` | `documentation` |
| `chore`, `refactor`, `style`, `test`, `ci`, `build`, `revert` | `chore` |

If an existing PR is missing its label, add it explicitly:

```bash
gh pr edit <number> --add-label <label>
```

## 3. Push and Create PR

Push the branch and create the PR targeting `main`:

```bash
git push -u origin "$(git branch --show-current)"
gh pr create \
  --base main \
  --head "$(git branch --show-current)" \
  --label "<label>" \
  --title "<type>(<optional-scope>): <concise summary>" \
  --body "<structured summary of changes and local verification results>"
```

Include in the PR body:
- concise bullet list of user-facing and technical changes;
- exact local verification commands run and their results (`bun run check`, `bun run test`, `bun run build`).

## 4. Ensure CodeRabbit Review After Every Push

When a PR is opened ready for review, marked ready, or updated by a push while ready, run this step even if no merge was requested. Obtain the PR number and current head SHA. After 30 seconds, inspect check runs for that exact SHA using `gh api repos/{owner}/{repo}/commits/<sha>/check-runs` and identify CodeRabbit by `app.slug == "coderabbitai"` and `name == "CodeRabbit"`. Check existing PR comments and review activity before requesting a review so an existing request or in-progress review for this head is not duplicated.

- If a CodeRabbit run is queued or in progress, wait for it; do not request another.
- If its completed run is skipped, or no run appears after the grace period and no request is already pending, request a review once with `gh pr comment <number> --body '@coderabbitai review'`. Wait for a fresh run or review activity for that head; a skipped run is not success.
- Poll every 15 seconds for up to 15 minutes. If the request fails, no fresh activity appears, or the review does not complete in time, report the blocker and links. Do not claim review success. If the head changes, repeat this process for the new SHA.

## 5. Watch CI, Wait for Reviews, and Merge (Only When Requested)

Never merge a PR unless the user explicitly asked to merge it.
Never ignore automated or human review results (for example CodeRabbit or maintainer reviews).

When merging is requested, require a completed CodeRabbit check with conclusion `success` for the exact current PR head SHA. Recheck the head SHA and its successful check immediately before merging; if it changed, restart verification. A skipped, missing, stale, failed, or pending check never satisfies this gate.

When merging is requested:

1. Watch PR checks until all required checks and automated review checks finish:
   ```bash
   gh pr checks <number> --watch --interval 10
   ```
2. If any required check fails, stop and report the failure URL/logs instead of merging.
3. Wait for review completion and inspect all review states and inline comments before merging:
   ```bash
   gh pr view <number> --json reviewDecision,reviews,comments
   gh api repos/{owner}/{repo}/pulls/<number>/comments
   ```
   - If an automated reviewer (such as CodeRabbit) or human reviewer is still in progress, wait until it finishes.
   - Read every review comment carefully. If any blocking issue, bug, security concern, or requested change is reported, **do not merge**: fix the issues, push the updates, re-run CI, and wait for the follow-up review to confirm no remaining issues.
   - Only proceed when CI is green, review has finished, and all actionable review findings are resolved (or explicitly waived by the user).
4. Merge using a merge commit (matching repository history):
   ```bash
   gh pr merge <number> --merge
   ```
5. Confirm the PR state is `MERGED` and has the expected label applied.

## Guardrails

- Never push directly to `main` or force-push shared branches unless explicitly instructed.
- Never merge while CI is failing/pending or while automated/human review is still running or has unresolved actionable findings.
- Do not bump versions, push tags, or create releases inside this skill; hand off to `openbaton-release` when releasing.
