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

## 4. Watch CI and Merge (Only When Requested)

Never merge a PR unless the user explicitly asked to merge it.

When merging is requested:

1. Watch PR checks until green:
   ```bash
   gh pr checks <number> --watch --interval 10
   ```
2. If any required check fails, stop and report the failure URL/logs instead of merging.
3. Merge using a merge commit (matching repository history):
   ```bash
   gh pr merge <number> --merge
   ```
4. Confirm the PR state is `MERGED` and has the expected label applied.

## Guardrails

- Never push directly to `main` or force-push shared branches unless explicitly instructed.
- Do not bump versions, push tags, or create releases inside this skill; hand off to `openbaton-release` when releasing.
