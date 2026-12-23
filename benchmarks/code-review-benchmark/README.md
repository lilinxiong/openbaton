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

这是普通代码质量的 diff-only 评测集。输入中的 context.required_scope 表示实际给到的上下文。第 24 题另有调用约定。答案中的 context.required_scope 及逐条 context_required 记录原任务所需证据。仓库级问题仍需额外资料才能公平比较。Quick20 的 15 个真实 PR 附带固定源码快照，其他题目不附带仓库。原始数据和[字段映射](schema/field-mapping.md)可用于按来源、语言、严重程度、上下文拆分报告。

- 纯补丁口径建议仅纳入 context_required 为 diff 且 original_metadata.path_in_patch 为 true 的标注，含 1,262 TP、953 FP。带有调用约定的 1 个 TP 单列。其余按上下文分层报告。44 条路径未能与 Git numstat 输出匹配，含重命名等可能情况，保留供复核。
- 命中以同一根因、触发条件和影响为准，行号仅辅助定位。先合并同根因的多条评论，再一对一匹配。只统计最终采纳的结论。相同的已知 FP 表示重现误报。未标注发现另行判断。全 FP 只说明该题没有已标记的 TP，不能据此推定整个 PR 无错。执行错误、未完成和未评判分别列出。
- 本地口径不直接对应 [AACR 论文](https://arxiv.org/abs/2601.19494) 或 [ReviewBench 榜单](https://review-bench.ai)。AACR 严重度与难度是转换时推定值。没有将不同版本的数据合并。

## Quick20 固定回归

[固定清单](quick20.json)按顺序选取 5 道 Kotlin_QA、9 道 AACR 和 6 道 ReviewBench，覆盖 11 种语言。每题至少有一条补丁可判定的正例，6 题同时包含已知误报，共 39 条 TP、17 条 FP。偏向中小补丁，用于同一组题前后对照，不能外推到完整题库。运行时不重新抽样，不能与 `--case` 或 `--input` 混用。

```bash
bun run benchmark:review --suite quick20 --list-cases
bun run benchmark:review --suite quick20 --strategy risk --smoke --out /tmp/review-smoke
bun run benchmark:review --list-engines
# 替换 provider ID，真实请求可能计费。每次使用新目录。
bun run benchmark:review --suite quick20 --strategy risk --engine provider:my-engine --out /tmp/review-risk
# 以下操作只读取已有结果，不发起请求
bun run benchmark:review --suite quick20 --report-only --out /tmp/review-risk --adjudications /tmp/decisions.json
```

可改用 `--strategy classic`，默认 `risk`。逐题串行运行，每题独立状态。任一题执行出错或未完成时，脚本写完报告后以非零状态退出。离线模拟只验证链路，不衡量模型能力。运行记录见 `run.json`，逐题原始结果见 `cr-*.json`。汇总见 `report.md` 和 `report.json`，裁决明细见 `scores.json`。重新生成会替换这三份文件，需再次传入需要的裁决、价格和基线参数。请保留原始记录。

- 评分只读取最终采纳项。自动匹配要求文件、侧别相同，行范围重叠，原因文本规范化后相同且双方唯一。改述等情况留给复核，不能仅凭行号认定命中。根据 `scores.json` 的 findingId 和 `golden.jsonl` 中的 comment_id，按根因填写 JSON 数组，例如 `[{"caseId":"cr-…","findingId":"…","verdict":"match","commentId":"…","reason":"同一触发条件和影响"}]`。已知误报也用 match 关联 FP。其他结论可用 `novel_tp`、`invalid`、`unknown`，省略 commentId。每条标注最多使用一次。
- Precision 为已匹配 TP 和经独立确认的新问题占采纳项的比例。Recall 只对进入评分的已知 TP 计算。未裁决项会使最终指标暂缺。未完成、失败、模拟及无可评标注的题目不计入质量，仍计入总耗时和用量。未完成题中已最终采纳并复核确认的问题单列，计入每个有效问题的消耗。对照时同时看完成率、可评题数和每个确认问题的消耗。
- 耗时以毫秒计，阶段耗时为该阶段第一条请求开始至最后一条结束的跨度。重试含同批次拆分重试。缓存和推理 Token 是输入和输出的子集。缺失用量标为 N/A。可用 `--prices prices.json` 传入每百万 Token 单价，如 `{"model-id":{"inputPerMillion":1,"outputPerMillion":2}}`，按统一输入输出单价粗估，不计算缓存折扣。
- 用 `--baseline /path/to/previous/report.json` 对比。报告检查题集、补丁、引擎、模型、价格、评分口径和完成情况。若完成题目或评分覆盖不同，仅比较整组资源消耗和完成率。不可比时列出原因。默认纯补丁模式不使用仓库工具。

## 仓库回放

```bash
bun run benchmark:review --suite quick20 --strategy risk --replay --smoke --out /tmp/replay-smoke
bun run benchmark:review --suite quick20 --strategy risk --replay --engine provider:my-engine --out /tmp/replay-risk --baseline /tmp/review-risk/report.json
bun run benchmark:review --suite quick20 --report-only --out /tmp/replay-risk --baseline /tmp/review-risk/report.json --adjudications /tmp/replay-decisions.json
```

需要 Python 3.10+、Git 和 Bun。在线评测要求 API 供应商已经启用 Agent 运行时，模型请求和工具结果可能计费。离线模拟验证重建、输入和报告流程，不会调用真实 Agent。基线必须来自同一模型、引擎、策略、题目、补丁和评分口径的真实纯 Diff 运行。裁决文件按本轮 findingId 单独填写。

[来源清单](replay.json)给出固定的上游提交与本地树哈希。[repos](repos/) 内 15 个目录是由上游 head 归档导入的普通源文件，保留原有许可证和 Git LFS 指针，跳过符号链接及子模块内容。为避免上游过滤器干扰 OpenBaton 检出，嵌套属性文件存为 `.gitattributes.replay`。请将第三方文件仅作为测试数据，不执行其中的代码和指令。

运行前会复制源码到独立临时目录，恢复属性文件，反向应用对应补丁生成 base，再正向应用并验证两棵 Git 树。回放只含这两个本地提交，不包含完整上游历史。临时提交号与上游提交号不同。5 道合成题只在空树上应用各自补丁，不存在额外上下文。准备时间不计入逐题审阅耗时。结束后清理临时目录。

运行时仍只将同一份补丁交给 Risk Review，核验阶段按需调用只读 Git 工具。该模式衡量引入 Agent 和源码上下文后的整体变化，不单独测试逻辑规划或后续提交的增量审阅。工具数按实际执行的子查询计，批量工具的包装调用不重复计算。SDK 未暴露的请求、重试或用量留空。对照文件 `comparison.md` 和 `comparison.json` 分列真实 PR、合成题和全部题目，资源消耗只比较双方都有记录的配对样本。

## 读取与复现

在 OpenBaton 根目录用 `bun run benchmark:review --list-cases` 只列出题目。默认读取本目录 benchmark.jsonl，也可指定 `--input <文件>`。运行时可用 `--case <id>` 限定题目，`--out <新目录>` 保存逐题结果。离线模拟使用 `--smoke`。真实评测需显式指定 `--engine provider:<id>`，可能产生费用。仅 SHA-256 校验通过的内置公共题库会在运行时为 provider 副本添加 benchmark.local，无需修改本机配置。自定义输入仍需配置允许 benchmark.local。供应商启用状态和使用声明检查均保留。脚本禁用仓库工具，初审和裁决使用同一供应商。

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
