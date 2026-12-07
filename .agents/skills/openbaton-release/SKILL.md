---
name: openbaton-release
description: Bump the OpenBaton version, verify build/CLI version alignment, tag main, trigger npm trusted publishing, and create a GitHub Release. Use only when the user explicitly asks to cut a release, bump the version, tag a release, or publish to npm / GitHub Releases. Do not use for ordinary PR creation without releasing (use openbaton-pr).
---

# OpenBaton Release Workflow

Cut a versioned release of `@zhouliuya/openbaton` to npm (via `.github/workflows/publish.yml`) and GitHub Releases.

## Preconditions

1. Confirm `cwd` is the OpenBaton repository root (`package.json` name is `@zhouliuya/openbaton`).
2. Confirm GitHub CLI auth is active with `repo` and `workflow` scopes: `gh auth status`.
3. Never start a release unless the user explicitly requested it.

## 1. Choose and Validate the Target Version

1. Read the current version from `package.json` and `src/cli.ts` (`export const VERSION = "..."`) and check existing tags:
   ```bash
   git tag -l --sort=-v:refname | head -n 5
   ```
2. Determine the target semver `X.Y.Z`:
   - Use the version specified by the user, or propose `patch` (bug fixes/docs), `minor` (backward-compatible features), or `major` (breaking changes) based on the commits since the last tag.
3. Verify `vX.Y.Z` does not already exist locally or on `origin`:
   ```bash
   git rev-parse -q --verify "refs/tags/vX.Y.Z"
   git ls-remote --tags origin "refs/tags/vX.Y.Z"
   ```
   If the tag already exists, stop and ask the user.

## 2. Bump Version and Verify Alignment

Update **both** files to the exact same version string `X.Y.Z`:
- `package.json`: `"version": "X.Y.Z"`
- `src/cli.ts`: `export const VERSION = "X.Y.Z";`

(Keeping both in sync is mandatory: `.github/workflows/publish.yml` packs the tarball and asserts `dist/bin/baton.js --version` equals `baton <package.json.version>`.)

Run local verification:

```bash
bun run check
bun run test
bun run build
node dist/bin/baton.js --version
```

Confirm stdout is exactly `baton X.Y.Z`.

Commit the version bump:

```bash
git add package.json src/cli.ts
git commit -m "release: 更新版本至 X.Y.Z"
```

## 3. Ensure the Release Commit Is on `origin/main`

`.github/workflows/publish.yml` enforces `git merge-base --is-ancestor HEAD origin/main`.

- If working on a feature/release branch, use `openbaton-pr` to push, label, pass `CI/test`, and merge the PR into `main` first.
- Switch to `main` and fast-forward to `origin/main`:
  ```bash
  git checkout main
  git pull --ff-only origin main
  ```
- Confirm `main` HEAD has `package.json` version `X.Y.Z` and a clean working tree.

## 4. Tag, Trigger npm Publish, and Create GitHub Release

1. Create and push the annotated tag `vX.Y.Z`:
   ```bash
   git tag -a "vX.Y.Z" -m "vX.Y.Z"
   git push origin "vX.Y.Z"
   ```
   Pushing `v*` automatically triggers `.github/workflows/publish.yml` (trusted publishing to npm).

2. Create the GitHub Release with concise release notes and a full changelog compare link from the previous tag (`vPREV...vX.Y.Z`):
   ```bash
   gh release create "vX.Y.Z" \
     --title "vX.Y.Z" \
     --notes "## What's New
   - <concise bullet summary>

   **Full Changelog**: https://github.com/lilinxiong/openbaton/compare/vPREV...vX.Y.Z"
   ```

3. Check the triggered `Publish npm` workflow run:
   ```bash
   gh run list --workflow publish.yml --limit 1
   ```
   Wait or report the run status/URL so the user knows whether npm publication succeeded.

## Guardrails

- Never run `npm publish` manually from a local machine; npm publishing is owned by GitHub Actions trusted publishing in `.github/workflows/publish.yml`.
- Never re-tag or overwrite an already-published version tag.
- Keep `openbaton-pr` and `openbaton-release` decoupled so either can be invoked independently or chained together.
