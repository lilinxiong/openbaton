#!/usr/bin/env python3
"""Build and safely install this OpenBaton source checkout.

The old installation is deliberately kept usable until the replacement has
passed dependency, test, build, executable, and clean-uninstall preflight.
This module keeps the orchestration helpers small and injectable so an
isolated test can exercise planning without touching the real user home.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
from pathlib import Path
from typing import Mapping, Sequence

_SCRIPT_DIR = Path(__file__).resolve().parent
if str(_SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(_SCRIPT_DIR))

from lib.local_baton_plan import (  # noqa: E402
    InstallationFootprint,
    InstallPlan,
    PACKAGE_NAME,
    PackageRegistration,
    PlannedAction,
    Runner,
    baton_home,
    build_plan,
    detect_installation,
    display_command,
    find_visible_command,
    host_home,
    installed_macos_app_bundle,
    invoke,
    parse_json_output,
    registered_host_skill_paths,
    resolve_path_without_following_links,
    validate_uninstall_plan,
)

REPO_ROOT = Path(__file__).resolve().parents[1]

__all__ = [
    "InstallationFootprint",
    "InstallPlan",
    "PACKAGE_NAME",
    "PackageRegistration",
    "PlannedAction",
    "REPO_ROOT",
    "Runner",
    "baton_home",
    "build_plan",
    "detect_installation",
    "display_command",
    "find_visible_command",
    "host_home",
    "install",
    "installed_macos_app_bundle",
    "invoke",
    "main",
    "parse_args",
    "recovery_guidance",
    "registered_host_skill_paths",
    "resolve_path_without_following_links",
    "run",
    "validate_uninstall_plan",
    "verify_installation",
]


def parse_args(argv: Sequence[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description=(
            "Install or incrementally update this OpenBaton checkout. Existing installations "
            "preserve user configuration by default; pass --clean to reset runtime state."
        )
    )
    parser.add_argument("--skip-install", action="store_true", help="skip 'bun install --frozen-lockfile'")
    parser.add_argument("--skip-tests", action="store_true", help="skip 'bun run test' (explicit opt-out)")
    parser.add_argument(
        "--clean", action="store_true",
        help="remove existing Baton runtime state and config before reinstalling (resets CLI profiles)",
    )
    parser.add_argument(
        "--dry-run", action="store_true",
        help="render the ordered install/update plan without changing the machine",
    )
    return parser.parse_args(argv)


def _cli_profile_sections(config_file: Path) -> set[str]:
    if not config_file.is_file():
        return set()
    try:
        content = config_file.read_text(encoding="utf-8")
    except OSError:
        return set()
    return {
        match.group(1).strip()
        for match in re.finditer(r"(?m)^\s*\[(cli\.[^\]]+)\]\s*(?:#.*)?$", content)
    }


def run(
    command: Sequence[str], *, dry_run: bool = False, env: Mapping[str, str] | None = None,
    capture: bool = False, noninteractive: bool = False, runner: Runner | None = None,
    cwd: Path = REPO_ROOT,
) -> str:
    print(f"+ {display_command(command)}", flush=True)
    if dry_run:
        return ""
    try:
        result = invoke(command, env=env, runner=runner, capture=capture, noninteractive=noninteractive, cwd=cwd)
    except subprocess.CalledProcessError as error:
        detail = "\n".join(
            part.strip() for part in (error.stdout, error.stderr)
            if isinstance(part, str) and part.strip()
        )
        raise RuntimeError(
            f"command failed ({error.returncode}): {display_command(command)}"
            + (f"\n{detail}" if detail else "")
        ) from error
    return result.stdout if capture else ""


def _manifest_host_files(home: Path) -> list[Path]:
    manifest_file = home / "install-manifest.json"
    if not manifest_file.is_file():
        raise RuntimeError(f"initialization did not write install manifest: {manifest_file}")
    try:
        manifest = json.loads(manifest_file.read_text(encoding="utf-8"))
        files = manifest["files"]
        if not isinstance(files, list) or any(not isinstance(item, dict) for item in files):
            raise TypeError("install manifest files must be a list of objects")
        return [Path(item["path"]) for item in files if item.get("kind") == "host-skill"]
    except (OSError, ValueError, KeyError, TypeError) as error:
        raise RuntimeError(f"installed manifest is invalid: {manifest_file}") from error


def verify_installation(
    *, env: Mapping[str, str] | None = None, repo_root: Path = REPO_ROOT,
    expected_mode: str, runner: Runner | None = None,
    prior_cli_sections: set[str] | None = None,
) -> tuple[Path, str]:
    values = env if env is not None else os.environ
    command = find_visible_command("baton", values)
    expected = (repo_root / "dist" / "bin" / "baton.js").resolve()
    if not command:
        raise RuntimeError("verification failed: baton is not on PATH")
    target = resolve_path_without_following_links(command)
    if target != expected:
        raise RuntimeError(f"verification failed: baton target is {target}, expected {expected}")
    output = run([str(repo_root / "dist" / "bin" / "baton.js"), "version"], env=values, runner=runner, capture=True, cwd=repo_root)
    version = next((line.strip() for line in output.splitlines() if line.strip().lower().startswith("baton ")), output.strip())
    if not version:
        raise RuntimeError("verification failed: baton version output is empty")
    global_skill = baton_home(values) / "SKILL.md"
    source_skill = repo_root / "SKILL.md"
    if not global_skill.is_file() or global_skill.read_bytes() != source_skill.read_bytes():
        raise RuntimeError(f"verification failed: global skill does not match {source_skill}")
    adapter_root = baton_home(values) / "adapters"
    missing_adapters = [str(adapter_root / adapter.name / "adapter.json") for adapter in repo_root.joinpath("adapters").iterdir()
                        if adapter.is_dir() and (adapter / "adapter.json").is_file()
                        if not (adapter_root / adapter.name / "adapter.json").is_file()]
    if missing_adapters:
        raise RuntimeError("verification failed: missing bundled adapters: " + ", ".join(missing_adapters))
    missing_hosts = [str(path) for path in _manifest_host_files(baton_home(values)) if not path.is_file()]
    if missing_hosts:
        raise RuntimeError("verification failed: missing manifest-owned host skills: " + ", ".join(missing_hosts))
    config = baton_home(values) / "config.toml"
    if not config.is_file():
        raise RuntimeError(f"verification failed: missing config file: {config}")
    if expected_mode in {"installed", "clean-reinstalled"}:
        if re.search(r"(?m)^\s*\[cli(?:\.|\s*\])", config.read_text(encoding="utf-8")):
            raise RuntimeError("verification failed: initialization restored a CLI profile")
    elif expected_mode == "updated":
        if prior_cli_sections:
            current_sections = _cli_profile_sections(config)
            missing_profiles = sorted(prior_cli_sections - current_sections)
            if missing_profiles:
                raise RuntimeError(
                    "verification failed: existing CLI profiles were not preserved: "
                    + ", ".join(missing_profiles)
                )
    else:
        raise RuntimeError(f"verification failed: invalid installation mode {expected_mode}")
    return command, version


def recovery_guidance(repo_root: Path = REPO_ROOT) -> str:
    cli = repo_root / "dist" / "bin" / "baton.js"
    return (
        "Recovery (cleanup has begun): inspect `command -v baton` and `~/.baton`, "
        f"then repair the global link (`bun link` or `npm link`) and run `{cli} init && {cli} update`; "
        "verify with `baton version`."
    )


def _require_runtime(env: Mapping[str, str]) -> None:
    if not find_visible_command("bun", env):
        raise RuntimeError("required command is not on PATH: bun")
    if not find_visible_command("node", env):
        raise RuntimeError("required command is not on PATH: node")


def install(
    args: argparse.Namespace, *, env: Mapping[str, str] | None = None,
    repo_root: Path = REPO_ROOT, runner: Runner | None = None,
) -> int:
    values = env if env is not None else os.environ
    if not (repo_root / "package.json").is_file():
        raise RuntimeError(f"package.json not found under repository root: {repo_root}")
    footprint = detect_installation(env=values, repo_root=repo_root, runner=runner)
    if footprint.command and footprint.registration is None:
        command = footprint.command or Path("<unknown>")
        raise RuntimeError(
            f"cannot establish supported package ownership for Baton command {command}; "
            "refusing cleanup or executable deletion"
        )
    plan = build_plan(args, footprint, env=values, repo_root=repo_root, runner=runner)
    print(f"Installation mode: {plan.mode}")
    if footprint.command:
        print(f"  existing command: {footprint.command} -> {footprint.resolved_command}")
    if footprint.baton_home.exists():
        print(f"  existing Baton home: {footprint.baton_home}")
    for path in footprint.host_skills:
        print(f"  existing host skill: {path}")
    if args.dry_run:
        for index, action in enumerate(plan.actions, 1):
            print(f"[{index}/{len(plan.actions)}] {action.label}")
            print(f"  + {display_command(action.command)}")
        print("Dry run complete; no commands were executed.")
        return 0

    _require_runtime(values)
    cleanup_started = False
    prior_cli_sections = (
        _cli_profile_sections(footprint.baton_home / "config.toml")
        if plan.mode == "updated"
        else set()
    )
    command: Path | None = None
    version = ""
    try:
        for action in plan.actions:
            if action.starts_cleanup:
                cleanup_started = True
            if action.kind == "verify":
                command, version = verify_installation(
                    env=values,
                    repo_root=repo_root,
                    expected_mode=plan.mode,
                    runner=runner,
                    prior_cli_sections=prior_cli_sections,
                )
                continue
            output = run(
                action.command,
                env=values,
                runner=runner,
                capture=action.capture,
                noninteractive=action.noninteractive,
                cwd=repo_root,
            )
            if action.kind == "build":
                built_cli = repo_root / "dist" / "bin" / "baton.js"
                if not built_cli.is_file():
                    raise RuntimeError(f"build did not create the expected CLI: {built_cli}")
            elif action.kind == "uninstall-preflight":
                validate_uninstall_plan(
                    parse_json_output(output), expected_dry_run=True, expected_applied=False,
                )
            elif action.kind == "uninstall-apply":
                validate_uninstall_plan(
                    parse_json_output(output), expected_dry_run=False, expected_applied=True,
                )
    except (OSError, subprocess.CalledProcessError, RuntimeError) as error:
        if cleanup_started:
            raise RuntimeError(f"{error}\n{recovery_guidance(repo_root)}") from error
        raise

    assert command is not None

    print(f"Local Baton {plan.mode} complete.")
    print(f"  checkout: {repo_root}")
    print(f"  command:  {command}")
    print(f"  target:   {resolve_path_without_following_links(command)}")
    print(f"  version:  {version}")
    if plan.mode == "updated":
        print("  config:   kept existing profiles")
        print("  next:     baton config --cli <adapter-id> ... (for newly added adapters)")
    else:
        print("  initialized: yes (no CLI profile selected)")
        print("  next: baton config")
    return 0


def main(argv: Sequence[str] | None = None) -> int:
    return install(parse_args(argv))


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except (RuntimeError, OSError, subprocess.CalledProcessError) as error:
        print(f"error: {error}", file=sys.stderr)
        raise SystemExit(1)
