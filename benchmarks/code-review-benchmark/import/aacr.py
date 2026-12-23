"""Normalize AACR-Bench v2.1 ordinary quality labels. No repositories required.

python3 import/aacr.py --output-dir /tmp/aacr
The output directory doubles as a checksum-verified offline input cache.
"""

import argparse
import hashlib
import json
from pathlib import Path
from urllib.request import urlopen

REVISION = "372237f3c35ef61e3eeb90e1fcb0eb465c19bef2"
ROOT = f"https://huggingface.co/datasets/Alibaba-Aone/aacr-bench/resolve/{REVISION}"
DATA = "data/v2.1/dataset.json"
CHECKSUMS = {
    DATA: "001c4b1c4f864c9dba72f7b36693e7ad80fc4fc995965c89541f4f198dc125ca",
    "LICENSE": "c71d239df91726fc519c6eb72d318ec65820627232b2f796219e87dcf35d0ab4",
}
CATEGORIES = {
    "Code Defect": ("correctness", "medium"),
    "Maintainability and Readability": ("maintainability", "low"),
    "Performance": ("performance", "medium"),
}
LEVELS = {
    "Diff Level": ("diff", "obvious"),
    "File Level": ("file", "moderate"),
    "Repo Level": ("repository", "deep"),
}


def read_source(directory, name):
    path = directory / Path(name).name
    if path.exists():
        raw = path.read_bytes()
    else:
        with urlopen(f"{ROOT}/{name}", timeout=60) as response:
            raw = response.read()
    if hashlib.sha256(raw).hexdigest() != CHECKSUMS[name]:
        raise ValueError(f"Unexpected SHA-256 for {path}")
    if not path.exists():
        path.write_bytes(raw)
    return raw


def task_for(row):
    url = row["pr_url"]
    repo, number = url.rsplit("/pull/", 1)
    owner, project = repo.split("/")[-2:]
    language = row["project_main_language"]
    return {
        "id": f"aacr-v2.1-{owner}-{project}-{number}".lower(),
        "schema_version": "1.0.0",
        "source": {
            "dataset": "aacr_bench", "dataset_version": "v2.1",
            "original_id": url, "url": url, "license": "Apache-2.0", "is_synthetic": False,
        },
        "language": {"C++": "cpp", "C#": "csharp"}.get(language, language.lower()),
        "task_type": "positive",
        "pr_metadata": {
            "repo_url": repo, "pr_number": int(number),
            # alibaba/aacr-bench@93c953cb5abf6bebe2c24871fd9a8000c865e84d
            # evaluation/converters/aacr_bench.py maps source -> base, target -> head.
            "base_commit": row["pr_source_commit"], "head_commit": row["pr_target_commit"],
            "changed_lines_count": row["pr_change_line_count"], "pr_category": row["pr_category"],
        },
        "diff": {"format": "git_commit_range"},
        "context": {"required_scope": "diff"},
        "golden_comments": [],
    }


def convert(rows):
    tasks = {}
    scopes = [level[0] for level in LEVELS.values()]
    for index, row in enumerate(rows):
        if row["category"] == "Security Vulnerability":
            continue
        if row["label"] != 1:
            raise ValueError(f"Unexpected v2.1 label at row {index}")
        task = tasks.setdefault(row["pr_url"], task_for(row))
        scope, difficulty = LEVELS[row["context"]]
        category, severity = CATEGORIES[row["category"]]
        if scopes.index(scope) > scopes.index(task["context"]["required_scope"]):
            task["context"]["required_scope"] = scope
        comment = {
            "comment_id": f"aacr-v2.1-row-{index}",
            "label": "tp",
            "location": {
                "file": row["path"], "side": row["side"],
                "start_line": row["from_line"], "end_line": row["to_line"],
            },
            "message": row["note"], "category": category, "severity": severity,
            "context_required": scope, "difficulty": difficulty,
            "original_metadata": {
                "dataset_url": f"{ROOT}/{DATA}", "row_index": index,
                "project_main_language": row["project_main_language"],
                "label": row["label"], "category": row["category"], "context": row["context"],
                "is_ai_comment": row["is_ai_comment"], "source_model": row["source_model"],
                "derived_fields": ["severity", "difficulty"],
            },
        }
        # Original PR threads may contain bots. Their author type is unknown.
        if row["is_ai_comment"]:
            comment["producer"] = {"type": "llm", "name": row["source_model"]}
        task["golden_comments"].append(comment)
    return list(tasks.values())


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output-dir", type=Path, required=True)
    directory = parser.parse_args().output_dir
    directory.mkdir(parents=True, exist_ok=True)
    read_source(directory, "LICENSE")
    tasks = convert(json.loads(read_source(directory, DATA)))
    output = directory / "cases.json"
    output.write_text(json.dumps(tasks, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"{len(tasks)} tasks, {sum(len(t['golden_comments']) for t in tasks)} TP -> {output}")


if __name__ == "__main__":
    main()
