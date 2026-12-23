"""Create the blind review input and a separate keyed evaluator file."""
import argparse
import collections
import concurrent.futures
import hashlib
import json
import pathlib
import re
import subprocess
import tarfile
import tempfile

Path = pathlib.Path
ROOT = Path(__file__).resolve().parents[1]
SNAPSHOT = "6f0a49005a246a3df5369731c7445968052801e2"
ARCHIVES = {
    "ClickHouse__ClickHouse": "8cbcfdb90ec594014b89523c15377a10d7d7eb1c86d2da31fe76f0808e07b87e",
    "astral-sh__uv": "9b5cb75899233574056eba9cbf01abedecae16f059c3f525cb202294a1a852ea",
    "comfyanonymous__ComfyUI": "f94264e12c7967329ffa2634e572f1f6a4da43544999a8f67fce666f5a76ce22",
    "keycloak__keycloak": "54f27c1b628959d4c5b86b1b62bc6d7c7edffd6f2201bec1abce2a9ef36bc802",
}


def digest(data):
    return hashlib.sha256(data).hexdigest()


def dump(row):
    return json.dumps(row, ensure_ascii=False, separators=(",", ":"), sort_keys=True) + "\n"


def download(url, path):
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".part")
    subprocess.run(["curl", "-fsSL", "--retry", "2", "--max-time", "900",
                    "--proto", "=https", "-o", str(tmp), url], check=True)
    tmp.replace(path)


def source(task):
    pr = task["pr_metadata"]
    repo = pr.get("mirror_url") or pr["repo_url"]
    base, head = pr["base_commit"], pr["head_commit"]
    if not re.fullmatch(r"https://github.com/[\w.-]+/[\w.-]+", repo) or not all(
            re.fullmatch("[0-9a-f]{40}", sha) for sha in (base, head)):
        raise ValueError(task["id"])
    return repo, base, head


def path_for(directory, task):
    _, base, head = source(task)
    return directory / "diffs" / f"{base}-{head}.diff"


def restore(directory, name, tasks, fetch):
    # Only use the object database. Never check out or execute upstream files.
    archive = directory / "archives" / (name + ".tar.gz")
    if not archive.exists() and fetch:
        download(f"https://huggingface.co/datasets/Alibaba-Aone/aacr-bench-repos/resolve/{SNAPSHOT}/repos/{name}.tar.gz", archive)
    if digest(archive.read_bytes()) != ARCHIVES[name]:
        raise ValueError(f"Invalid archive {name}")
    with tempfile.TemporaryDirectory() as tmp:
        git = ["git", "--git-dir", tmp]
        subprocess.run(["git", "init", "--bare", "--template=", "-q", tmp], check=True)
        with tarfile.open(archive) as tar:
            for member in tar:
                rel = member.name.removeprefix(name + "/.git/")
                if not member.isfile() or not re.fullmatch(r"objects/(pack/pack-[a-f0-9]+\.(pack|idx)|[0-9a-f]{2}/[0-9a-f]{38})|shallow", rel):
                    continue
                dest = Path(tmp) / rel
                dest.parent.mkdir(exist_ok=True, parents=True)
                dest.write_bytes(tar.extractfile(member).read())
        for task in tasks:
            _, base, head = source(task)
            data = subprocess.check_output(git + ["diff", "--no-ext-diff", "--no-textconv", base + "..." + head, "--"])
            path_for(directory, task).write_bytes(data)


def prepare(directory, tasks, fetch):
    (directory / "diffs").mkdir(exist_ok=True)
    def retrieve(task):
        path = path_for(directory, task)
        if path.exists():
            return
        repo, base, head = source(task)
        if fetch:
            try:
                download(f"{repo}/compare/{base}...{head}.diff", path)
                return
            except subprocess.CalledProcessError:
                pass
        name = repo.split("github.com/")[1].replace("/", "__")
        if name not in ARCHIVES:
            raise FileNotFoundError(path)
        return name

    missing = collections.defaultdict(list)
    with concurrent.futures.ThreadPoolExecutor(4) as pool:
        for name, task in zip(pool.map(retrieve, tasks), tasks):
            if name:
                missing[name].append(task)
    for name, group in missing.items():
        restore(directory, name, group, fetch)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("cache", type=Path)
    parser.add_argument("--fetch", action="store_true")
    args = parser.parse_args()
    tasks = [task for folder in ("aacr", "reviewbench")
             for task in json.loads((args.cache / folder / "cases.json").read_text())]
    prepare(args.cache, tasks, args.fetch)
    samples = json.loads((ROOT / "examples/unified-samples.json").read_text())
    tasks.extend(t for t in samples if t["source"]["dataset"] == "jetbrains_kotlin_qa")
    tasks.extend(json.loads((ROOT / "kotlin_qa/synthetic.json").read_text()))
    inputs, answers, seen = [], [], set()
    for task in tasks:
        key = task["id"]
        if task["source"]["is_synthetic"]:
            patch = task["diff"]["unified_diff"]
            if key == "kotlinqa-24-async-swallows-ceh":
                patch = patch.replace("@@ -0,0 +1,18 @@", "@@ -0,0 +1,17 @@")
                task["pr_metadata"]["changed_lines_count"] = task["diff"]["files"][0]["additions"] = 17
                task["diff"]["unified_diff"] = patch
            task["source"]["dataset_version"] = "bc09ab4a3475f3d6e6caa40ebf7a0f4f5dacb21c"
        else:
            raw = path_for(args.cache, task).read_bytes()
            patch = raw.decode("utf8", errors="replace")
            if not patch.startswith("diff --git "):
                raise ValueError(key)
        # Validate unified-diff syntax without applying the change. Disable
        # rename contraction in the path check by using NUL-delimited output.
        with tempfile.TemporaryDirectory() as tmp:
            numstat = subprocess.check_output(["git", "apply", "--whitespace=nowarn", "--numstat", "-z", "-"],
                                             cwd=tmp, input=patch.encode())
        paths = set()
        for record in numstat.decode().split("\0"):
            if record:
                paths.add(record.split("\t", 2)[-1])
        if not paths:
            raise ValueError("No paths: " + key)
        for comment in task["golden_comments"]:
            meta = comment.setdefault("original_metadata", {})
            meta["path_in_patch"] = comment["location"]["file"] in paths
        sha = digest(patch.encode())
        if sha in seen or not re.search(r"^@@ ", patch, re.M):
            raise ValueError("Duplicate or empty patch " + key)
        seen.add(sha)
        case_id = "cr-" + sha[:20]
        context = {"required_scope": "diff"}
        if task["context"].get("domain_notes"):
            context = {"required_scope": "spec_or_runtime", "domain_notes": task["context"]["domain_notes"]}
        inputs.append({"id": case_id, "language": task["language"], "context": context,
                       "diff": {"format": "unified_diff", "unified_diff": patch}})
        # Keep the upstream context requirement for stratified evaluation.
        task["id"] = case_id
        answers.append(task)
    if len(set(t["id"] for t in inputs)) != len(tasks):
        raise ValueError("Duplicate case ID")
    for name, rows in [("benchmark", inputs), ("golden", answers)]:
        data = "".join(map(dump, sorted(rows, key=lambda t: t["id"]))).encode()
        (ROOT / (name + ".jsonl")).write_bytes(data)
        print(name, len(rows), len(data), digest(data))
    print(collections.Counter(x["source"]["dataset"] for x in tasks))
    print(collections.Counter(c["label"] for x in tasks for c in x["golden_comments"]))


if __name__ == "__main__":
    main()
