"""Build isolated Git snapshots for the real quick20 cases. No golden input."""
import argparse
from concurrent.futures import ThreadPoolExecutor, as_completed
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
from tempfile import TemporaryDirectory

DATA = Path(__file__).resolve().parents[1] / "benchmarks/code-review-benchmark"


def copy_source(source, dest):
    if not stat.S_ISDIR(source.lstat().st_mode):
        raise ValueError(f"Expected a source directory: {source}")
    dest.mkdir()
    for entry in source.iterdir():
        if entry.name.lower() == ".git":
            raise ValueError(f"Unexpected Git metadata in {source}")
        name = ".gitattributes" if entry.name == ".gitattributes.replay" else entry.name
        target = dest / name
        mode = entry.lstat().st_mode
        if target.exists():
            raise ValueError(f"Duplicate path: {target}")
        if stat.S_ISDIR(mode):
            copy_source(entry, target)
        elif stat.S_ISREG(mode):
            shutil.copy(entry, target)
        else:
            raise ValueError(f"Unsupported file type in replay source: {entry}")


def snapshot(dest, meta, patch):
    env = dict(PATH=os.environ["PATH"], GIT_CONFIG_NOSYSTEM="1",
               GIT_CONFIG_GLOBAL=os.devnull, GIT_ATTR_NOSYSTEM="1")
    for role in ("AUTHOR", "COMMITTER"):
        env[f"GIT_{role}_NAME"] = "Replay"
        env[f"GIT_{role}_EMAIL"] = "replay@example.invalid"
        env[f"GIT_{role}_DATE"] = "2000-01-01T00:00:00Z"

    def git(*args, data=None):
        return subprocess.check_output(["git", "-c", "core.hooksPath=/dev/null", "-c", "core.safecrlf=false", *args],
                                       env=env, cwd=dest, input=data).decode().strip()

    # Also catch names the filesystem normalizes to .git.
    if (dest / ".git").exists():
        raise ValueError("Unexpected Git metadata in source")
    git("init", "-q", "--template=", "-b", "replay-head")
    git("add", "-f", "--", ".")
    head = git("write-tree")
    git("apply", "--cached", "--reverse", "--whitespace=nowarn", "-", data=patch)
    base = git("write-tree")
    git("apply", "--cached", "--whitespace=nowarn", "-", data=patch)
    if git("write-tree") != head or base == head:
        raise ValueError("Patch round trip failed")
    if (head, base) != (meta["headTree"], meta["baseTree"]):
        raise ValueError("Reconstructed Git trees differ from replay.json")
    # Local commits represent the given diff, which can start at a merge base.
    parent = git("commit-tree", base, "-m", "Replay base")
    commit = git("commit-tree", head, "-p", parent, "-m", "Replay head")
    git("update-ref", "refs/heads/replay-base", parent)
    git("update-ref", "refs/heads/replay-head", commit)
    if git("status", "--porcelain"):
        raise ValueError("Replay checkout differs from HEAD")


def prepare(repos, case, meta, patch):
    if not re.fullmatch(r"cr-[0-9a-f]{20}", case):
        raise ValueError("Invalid case ID")
    repo, head = meta["repoUrl"], meta["headSha"]
    if not re.fullmatch(r"https://github.com/[\w-][\w.-]*/[\w-][\w.-]*", repo) or not all(
            re.fullmatch("[a-f0-9]{40}", sha) for sha in (head, meta["baseSha"])):
        raise ValueError("Invalid source")
    target = repos / case
    if target.exists() or target.is_symlink():
        raise FileExistsError(target)
    with TemporaryDirectory(prefix=case, dir=repos) as tmp:
        dest = Path(tmp) / "repo"
        copy_source(DATA / "repos" / case, dest)
        snapshot(dest, meta, patch)
        dest.rename(target)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repos", required=True, type=Path)
    parser.add_argument("--jobs", default=6, type=int)
    parser.add_argument("--case", action="append", help="Only prepare the given case (repeatable)")
    args = parser.parse_args()
    manifest = json.loads((DATA / "replay.json").read_text())
    ids = args.case or list(manifest)
    if set(ids) - manifest.keys() or len(ids) != len(set(ids)):
        parser.error("Unknown or duplicate case ID")
    with (DATA / "benchmark.jsonl").open(encoding="utf-8") as rows:
        patches = {row["id"]: row["diff"]["unified_diff"].encode()
                   for row in map(json.loads, rows) if row["id"] in ids}
    args.repos.mkdir(parents=True, exist_ok=True)
    failed = False
    with ThreadPoolExecutor(args.jobs) as pool:
        tasks = {pool.submit(prepare, args.repos, case, manifest[case], patches[case]): case
                 for case in ids if manifest[case]["kind"] == "repository"}
        for future in as_completed(tasks):
            case = tasks[future]
            try:
                future.result()
                print(case, "ready", flush=True)
            except Exception as error:
                print(case, error, flush=True)
                failed = True
    raise SystemExit(int(failed))


if __name__ == "__main__":
    main()
