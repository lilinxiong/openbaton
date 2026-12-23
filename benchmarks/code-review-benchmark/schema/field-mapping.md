# 三方数据源字段映射规范（Unified Schema v1.0.0）

本文档说明如何将 **AACR-Bench**、**ReviewBench** 与 **JetBrains/Kotlin_QA** 映射到 [unified-review-schema.json](unified-review-schema.json)。

## 1. 任务级（PR / Case）映射

| 统一字段 | AACR-Bench (`data/v2.1/dataset.json`) | ReviewBench (`manifest.json` + `golden/*.json`) | JetBrains/Kotlin_QA (合成改写) |
| :--- | :--- | :--- | :--- |
| `id` | `aacr-{version}-{owner}-{repo}-{pr}` | `rb-{pr_key}` | `kotlinqa-{row_idx:02d}` |
| `source.dataset` | `"aacr_bench"` | `"review_bench"` | `"jetbrains_kotlin_qa"` |
| `source.is_synthetic` | `false` | `false` | `true` |
| `language` | `project_main_language` (转小写归一化，如 `C++` → `cpp`) | manifest.language | `"kotlin"` |
| `task_type` | `positive_samples` → `"positive"`；`v1/negative_samples` → `"negative"` | 若 `findings` 同时含 `tp`/`fp` → `"mixed"`；仅 `tp` → `"positive"` | `"positive"`（可另造干净负样本） |
| `pr_metadata.base_commit` | `pr_source_commit` | `base` | 省略 |
| `pr_metadata.head_commit` | `pr_target_commit` | `head` | 省略 |
| `pr_metadata.changed_lines_count` | `change_line_count` | 由 git diff 统计 | 由合成 diff 统计 |
| `diff.format` | `"git_commit_range"` | `"git_commit_range"` | `"unified_diff"` |
| `context.required_scope` | 取 `comments[].context` 的最高层级：`Diff Level`→`diff`，`File Level`→`file`，`Repository Level`→`repository` | 默认 `"repository"`（或按单条评论人工标注） | `"diff"` / `"file"` / `"spec_or_runtime"` |

## 2. 评论级（`golden_comments[]`）映射

| 统一字段 | AACR-Bench (`comments[]`) | ReviewBench (`findings[]`) | JetBrains/Kotlin_QA |
| :--- | :--- | :--- | :--- |
| `label` | `positive_samples` → `"tp"`；`negative_samples` → `"fp"` | `tp_fp` (`"tp"` / `"fp"`) | `"tp"` |
| `location.file` | `path` | `file` | 合成路径，如 `src/main/kotlin/...` |
| `location.start_line` / `end_line` | `from_line` / `to_line` | `start_line` / `end_line` | 合成 diff 中的目标行号 |
| `location.side` | `side` (`"right"` / `"left"`) | 默认 `"right"` | `"right"` |
| `message` | `note` | `message` | 基于 `Answer` 改写为审查口吻的指出与根因 |
| `severity` | 由 `category` 映射基线（`Security Vulnerability`→`high`，`Code Defect`→`high`/`medium`，`Performance`→`medium`，`Maintainability`→`low`） | `severity` (`High`→`high`, `Medium`→`medium`, `Low`→`low`) | 人工按缺陷影响分级（A 级多为 `high`/`medium`，B 级多为 `low`/`nit`） |
| `difficulty` | `Diff Level`→`obvious`，`File Level`→`moderate`，`Repository Level`→`deep` | 结合行距/跨文件依赖标注 `obvious` / `moderate` / `deep` | A 级语言深坑→`deep` 或 `moderate`；B 级风格简化→`obvious` |
| `context_required` | `Diff Level`→`diff`，`File Level`→`file`，`Repository Level`→`repository` | 默认 `"repository"` 或按需细化 | `"diff"` / `"file"` / `"spec_or_runtime"` |
| `category` | 见下方分类映射表 | 见下方分类映射表 | 按主题归入 `concurrency_lifecycle` / `correctness` / `performance` / `idiomatic_style` |

## 3. 问题分类（`category`）归一化对照

| 统一枚举值 | AACR-Bench 原值 | ReviewBench 原值 | Kotlin_QA 常见主题 |
| :--- | :--- | :--- | :--- |
| `correctness` | `Code Defect` | `Correctness` | `equals` 对称性、冷流未 collect、reified 擦除 |
| `concurrency_lifecycle` | *(归入 Code Defect，可二次细分)* | *(归入 Reliability/Correctness)* | 协程异常传播、GlobalScope、Compose `LaunchedEffect` key |
| `security` | `Security Vulnerability` | `Security` | — |
| `performance` | `Performance` | `Performance` | 集合链式操作未用 `Sequence` |
| `reliability` | `Code Defect` | `Reliability` | 优雅停机、取消信号处理 |
| `api_architecture` | — | `API architecture` | `@DslMarker` 作用域隔离 |
| `maintainability` | `Maintainability and Readability` | `Maintainability` | 标准库简化 |
| `testing` | — | `Testing` | `StandardTestDispatcher` 调度行为 |
| `documentation` | — | `Documentation` | — |
| `idiomatic_style` | `Maintainability and Readability` | `Accessibility` / 风格类 | `var`→`val`、`apply`、`when` 区间 |
