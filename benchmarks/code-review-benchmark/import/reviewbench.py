"""Import ordinary quality findings from the pinned public ReviewBench release."""

import argparse
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
import json
from pathlib import Path
import re
import time
from urllib.request import urlopen

REVISION = "64281f31df0863f584544d481463d9efe14d8dfb"
RAW = f"https://raw.githubusercontent.com/review-bench/ReviewBench/{REVISION}"


def fetch(path):
    for attempt in range(4):
        try:
            with urlopen(f"{RAW}/{path}", timeout=35) as response:
                return response.read()
        except OSError:
            if attempt == 3:
                raise
            time.sleep(2 ** attempt)


def golden(pr):
    key = f"{pr['nwo'].replace('/', '_')}_{pr['pr_number']}-{pr['head'][:8]}"
    data = json.loads(fetch(f"golden/{key}.json"))
    if data["pr_key"] != key or any(
        data["pr"][field] != pr[field] for field in ("repo", "pr_number", "base", "head")
    ):
        raise ValueError(f"Manifest and golden PR mismatch for {key}")
    return data



DIFFICULTY = {"easy": "obvious", "medium": "moderate", "hard": "deep"}
# Both non-local scopes permit cross-file reasoning. Keep the exact upstream
# distinction in original_metadata rather than manufacturing a runtime need.
SCOPE = {
    "diff-only": "diff",
    "diff-plus-related-files": "repository",
    "broader-project-context": "repository",
}
PRODUCER = {"human_review": "human", "deterministic_tool": "tool",
            "llm_review": "llm", "ccr": "llm"}


def normalize(task_id, index, row):
    producer = row["producer"]
    return {
        "comment_id": f"{task_id}-{index}",
        "label": row["tp_fp"],
        "location": {
            "file": row["file"], "side": "right",
            "start_line": row["start_line"], "end_line": row["end_line"],
        },
        "message": row["message"],
        "severity": row["severity"],
        "difficulty": DIFFICULTY[row["difficulty"]],
        "context_required": SCOPE[row["context_required"]],
        "category": row["category"].replace("-", "_"),
        "producer": {"type": PRODUCER[producer.split(":")[0]], "name": producer},
        "original_metadata": row,
    }


def convert(pr, data, stats):
    key = data["pr_key"]
    task_id = f"rb-{key}"
    rows = data["findings"]
    stats["raw"] += len(rows)
    comments = []
    seen = set()
    for index, row in enumerate(rows, 1):
        if row["category"] == "security":
            stats["excluded_category"] += 1
            continue
        # Keep independent judgements by different producers.
        fingerprint = (row["file"], row["start_line"], row["end_line"],
                       row["message"].strip(), row["producer"], row["tp_fp"])
        if fingerprint in seen:
            stats["duplicates"] += 1
            continue
        seen.add(fingerprint)
        comments.append(normalize(task_id, index, row))

    positives = [c for c in comments if c["label"] == "tp"]
    if not comments or (not positives and any(r["tp_fp"] == "tp" for r in rows)):
        stats["excluded_prs"] += 1
        print("Skipping PR with no eligible labels or all TPs filtered:", key)
        return None
    kind = "positive" if len(positives) == len(comments) else "mixed" if positives else "negative"
    stats[kind] += 1
    stats.update(c["label"] for c in comments)
    scope = "repository" if any(
        c["context_required"] == "repository" for c in positives
    ) else "diff"
    language = pr["language"]
    return {
        "id": task_id,
        "schema_version": "1.0.0",
        "source": {
            "dataset": "review_bench", "dataset_version": REVISION,
            "original_id": key, "url": pr["pr_url"], "license": "MIT",
            "is_synthetic": False,
        },
        "language": {"C#": "csharp", "C++": "cpp"}.get(language, language.lower().replace(" ", "_")),
        "task_type": kind,
        "pr_metadata": {
            "repo_url": pr["repo"],
            "mirror_url": "https://github.com/review-bench/" + pr["nwo"].replace("/", "_"),
            "pr_number": pr["pr_number"], "title": pr["title"], "body": pr["body"],
            "base_commit": pr["base"], "head_commit": pr["head"],
            "changed_lines_count": pr["lines_added"] + pr["lines_removed"],
        },
        "diff": {"format": "git_commit_range"},
        "context": {"required_scope": scope},
        "golden_comments": comments,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output-dir", type=Path, required=True)
    output = parser.parse_args().output_dir
    manifest = fetch("corpus/manifest.json")
    license_text = fetch("LICENSE")
    unique = {}
    for pr in json.loads(manifest):
        if not all(re.fullmatch("[0-9a-f]{40}", pr[k]) for k in ("base", "head")):
            raise ValueError(f"Unpinned commits for {pr['pr_url']}")
        identity = (pr["repo"].lower(), pr["pr_number"], pr["base"], pr["head"])
        unique.setdefault(identity, pr)
    if len(unique) != 219:
        raise ValueError("Unexpected pinned manifest size")

    stats = Counter()
    cases = []
    with ThreadPoolExecutor(max_workers=10) as pool:
        for pr, data in zip(unique.values(), pool.map(golden, unique.values())):
            case = convert(pr, data, stats)
            if case:
                cases.append(case)

    output.mkdir(parents=True, exist_ok=True)
    (output / "manifest.json").write_bytes(manifest)
    (output / "LICENSE").write_bytes(license_text)
    (output / "cases.json").write_text(
        json.dumps(cases, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )
    print(f"{len(cases)} tasks", dict(stats))


if __name__ == "__main__":
    main()
