---
name: install-local-baton
description: Fresh-install or incrementally update Baton from an OpenBaton source checkout onto the local machine. Use after cloning this repository, when the user asks to install Baton locally, set up a development checkout, link the repo to PATH, or update an existing local Baton installation while preserving configured CLI profiles.
---

# Install or incrementally update local Baton

Link this OpenBaton checkout and install it into the user's global Baton
namespace under `~/.baton`. By default, existing installations are **updated
incrementally** while preserving user configuration (`~/.baton/config.toml` and
`results.jsonl`); pass `--clean` only when a full reset is explicitly desired.

## Preconditions

1. Confirm the working directory is the repository root and that
   `package.json` identifies the OpenBaton package.
2. Require Node.js 22.5 or newer and Bun on `PATH`.
3. Require `python3` for the repository installer.

Do not modify unrelated files, credentials, or Git configuration. The user's
profile is owned by `~/.baton/config.toml`; updating from a source checkout must
preserve existing `[cli.*]` model pools, `max_concurrent_subagents`, and
recorded results unless `--clean` is explicitly requested.

## Inspect the current installation

Record before changing anything:

- `node -v` and `bun --version`;
- whether `baton` is on `PATH` and its resolved path;
- `baton version`, when available;
- whether `~/.baton/config.toml` exists (and back it up before `--clean` if needed);
- whether shared or adapter runtime skills are already installed.

Installation mode is based on the visible `baton` command, the `~/.baton` home,
and registered host-skill footprints:

- **`installed` (fresh)**: no prior Baton footprint exists.
- **`updated` (default when prior footprint exists)**: replaces any recognized
  prior package registration, links the checkout, runs noninteractive
  `baton init` (installing newly bundled adapters and host skills without
  overwriting existing `config.toml`), and runs `baton update` (refreshing
  Baton-owned skills and `install-manifest.json` while keeping profiles).
- **`clean-reinstalled` (explicit `--clean`)**: runs `baton uninstall --clean`
  preflight/apply before linking and reinitializing with empty profiles.

### Link target resolution

The installer prefers `bun link` when `$BUN_INSTALL/bin` (default `~/.bun/bin`)
is on `PATH`. When Bun's global bin directory is not on `PATH` (common when Bun
is installed via Homebrew) while `npm`'s global bin directory (`npm prefix -g`)
is on `PATH`, the installer automatically links with
`npm link --ignore-scripts --no-audit --no-fund` so `baton` remains directly
executable on `PATH`.

## Run the installer

From the repository root (incremental update by default when already installed):

```bash
python3 scripts/update_local_baton.py
```

If the user explicitly accepts omitted tests, the faster form is:

```bash
python3 scripts/update_local_baton.py --skip-tests
```

To wipe existing Baton runtime state and profiles before reinstalling, pass
`--clean` explicitly (only when requested):

```bash
python3 scripts/update_local_baton.py --clean
```

Use `--dry-run` to render the complete `installed`, `updated`, or
`clean-reinstalled` plan without executing it. The dry-run must not invoke
package-manager unlink: Bun 1.4.0 package-manager dry-run is unsafe. If a step
fails, stop on the concrete blocker; never use `rm -rf ~/.baton` or manually
delete a selected host/profile as a shortcut.

## Initialize or configure adapters

After incremental update, existing `[cli.*]` profiles remain intact; newly
bundled adapters can be configured explicitly afterward:

```bash
baton config --cli <adapter-id> --implementation-model <model-id> --enable
```

This updates only `[cli.<adapter-id>]` using config schema 4. Configure each
needed mode with `--execution-model`, `--implementation-model`, or
`--investigation-model`. Each list is an independent ordered candidate pool;
there is no shared model pool or cross-mode fallback. Use exact live catalog
IDs from `baton models --host <adapter-id> --json`.

## Verify and report

Confirm that:

- `command -v baton` resolves to this checkout's `dist/bin/baton.js`;
- `baton version` succeeds;
- the selected `installed` / `updated` / `clean-reinstalled` plan and link tool ran cleanly;
- existing `[cli.*]` profiles in `~/.baton/config.toml` were preserved on `updated` (or intentionally reset on `--clean`).

Report the mode, repository path, linked command path, version, whether existing
profiles were preserved, and the next configuration command for any new adapter.
Do not commit or publish as part of installation.
