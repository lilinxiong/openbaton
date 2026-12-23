# OpenBaton Code Review Benchmark v1

[benchmark.jsonl](benchmark.jsonl) 是唯一的测试输入。373 行 UTF-8 JSON，每行一份完整的文本补丁，包含 364 个真实 PR 和 9 个合成变更。读取时只按 LF 分行。模型仅接收补丁和可选调用约定。无需克隆仓库。代码及补丁中的文字均按不可信数据处理。

[golden.jsonl](golden.jsonl) 供独立评估使用。两份文件按同一 ID 排序，按 ID 关联。请勿将答案、原始 QA、来源元数据、评判规则或当前仓库工作区提供给被评模型。ID 由规范化补丁的 SHA-256 前 20 个十六进制字符生成。输入和答案分别遵循 [输入 Schema](schema/input.schema.json) 和 [标注 Schema](schema/unified-review-schema.json)。

| 数据来源 | 任务 | TP 标注 | FP 标注 | 选取方式 |
| --- | ---: | ---: | ---: | --- |
| [JetBrains Kotlin_QA](https://huggingface.co/datasets/JetBrains/Kotlin_QA/tree/bc09ab4a3475f3d6e6caa40ebf7a0f4f5dacb21c) | 9 | 9 | 0 | 47 条原始问答中的 A 级题，改写为可编译的 Kotlin 补丁 |
| [AACR-Bench v2.1](https://huggingface.co/datasets/Alibaba-Aone/aacr-bench/tree/372237f3c35ef61e3eeb90e1fcb0eb465c19bef2/data/v2.1) | 148 | 827 | 0 | 按 PR 合并评论，保留官方上下文深度 |
| [ReviewBench](https://github.com/review-bench/ReviewBench/tree/64281f31df0863f584544d481463d9efe14d8dfb) | 216 | 2,493 | 1,754 | 固定 manifest 与 golden，包含 208 个混合、7 个全 TP、1 个全 FP 任务 |
| 合计 | 373 | 3,329 | 1,754 | 5,083 条标注，可能有多位评审描述同一根因 |

## 使用范围

这是普通代码质量的 diff-only 评测集。输入中的 context.required_scope 表示实际给到的上下文。第 24 题另有调用约定。答案中的 context.required_scope 及逐条 context_required 记录原任务所需证据。仓库级问题仍需额外资料才能公平比较。此包没有随附完整仓库。原始数据和[字段映射](schema/field-mapping.md)可用于按来源、语言、严重程度、上下文拆分报告。

- 纯补丁口径建议仅纳入 context_required 为 diff 且 original_metadata.path_in_patch 为 true 的标注，含 1,262 TP、953 FP。带有调用约定的 1 个 TP 单列。其余按上下文分层报告。44 条路径未能与 Git numstat 输出匹配，含重命名等可能情况，保留供复核。
- 命中以同一根因、触发条件和影响为准，行号仅辅助定位。先合并同根因的多条评论，再一对一匹配。只统计最终采纳的结论。相同的已知 FP 表示重现误报。未标注发现另行判断。全 FP 只说明该题没有已标记的 TP，不能据此推定整个 PR 无错。执行错误、未完成和未评判分别列出。
- 本地口径不直接对应 [AACR 论文](https://arxiv.org/abs/2601.19494) 或 [ReviewBench 榜单](https://review-bench.ai)。AACR 严重度与难度是转换时推定值。没有将不同版本的数据合并。

## 读取与复现

在 OpenBaton 根目录用 `bun run benchmark:review --list-cases` 只列出题目。默认读取本目录 benchmark.jsonl，也可指定 `--input <文件>`。运行时可用 `--case <id>` 限定题目，`--out <新目录>` 保存逐题结果。离线模拟使用 `--smoke`。真实评测需显式指定 `--engine provider:<id>` 且配置允许 benchmark.local，可能产生费用。脚本禁用仓库工具，初审和裁决使用同一供应商。

如需从上游重建，进入本目录后执行以下数据转换命令。需 Python 3.10+、Git、curl 和网络。重建会写入两份 JSONL。上游 diff 的渲染可能改变，以本次 [SHA256SUMS](SHA256SUMS) 为版本依据。

```bash
cache=$(mktemp -d)
python3 import/aacr.py --output-dir "$cache/aacr"
python3 import/reviewbench.py --output-dir "$cache/reviewbench"
python3 import/pack.py "$cache" --fetch
shasum -a 256 -c SHA256SUMS
```

- [Kotlin 原始问答](kotlin_qa/raw_47.json)、[筛选说明](kotlin_qa/review-candidates.md)与[新增 8 题](kotlin_qa/synthetic.json)保留供追溯。[旧样例](examples/unified-samples.json)仅取 Kotlin 第 24 题，修正新增行数 18 为 17。另两个示意样例不参与打包。
- 按 [AACR 官方转换器](https://github.com/alibaba/aacr-bench/blob/93c953cb5abf6bebe2c24871fd9a8000c865e84d/evaluation/converters/aacr_bench.py)将 pr_source_commit 作为 base，pr_target_commit 作为 head。使用三点 diff。9 个不可直接获取的变更通过 [AACR 固定快照](https://huggingface.co/datasets/Alibaba-Aone/aacr-bench-repos/tree/6f0a49005a246a3df5369731c7445968052801e2)恢复。ReviewBench 使用[官方镜像](https://github.com/review-bench)及固定 base、head。两个补丁的非 UTF-8 字节按替代字符解码。
- 排除 security 分类标注，AACR 36 条、ReviewBench 300 条。ReviewBench 中两个 PR 无剩余标注，一个 PR 过滤后会造成假负例，均未纳入。原始 PR 补丁保持整单。JetBrains 与 AACR 数据许可见 [Apache 2.0](licenses/Apache-2.0.txt)，ReviewBench 见 [MIT](licenses/ReviewBench-MIT.txt)。各 PR 代码沿用原项目许可，来源见答案文件。此包供本地评估使用。
