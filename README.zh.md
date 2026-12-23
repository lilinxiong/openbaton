# Baton

[English](README.md) | **中文**

[![npm version](https://img.shields.io/npm/v/%40zhouliuya%2Fopenbaton)](https://www.npmjs.com/package/@zhouliuya/openbaton)
[![CI](https://github.com/lilinxiong/openbaton/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/lilinxiong/openbaton/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

Baton 帮助你的编程 agent 选择模型、准备聚焦的任务，并通过当前宿主的原生子 agent 委派工作。

## 为什么使用 Baton？

- **精简上下文**：给 worker 提供包含范围、已定结论和验收条件的简短任务说明，减少整段对话的重复传递。
- **批量准备**：多个独立任务共享一次模型目录查询，同时保留各自的模型选择和约束。
- **增量接续**：同一任务的后续反馈复用已有原生 worker，只发送变化内容。
- **执行期早停与越界守卫**：在任务说明中可选配置 `guardrails`（写前确认 `checkpoint: "before-write"`、重试/文件数/diff 行数上限、自定义熔断条件），让跑偏或卡住的 worker 提前暂停交棒；并通过 `baton guard --brief FILE --json` 进行零 token 的本地 git 越界校验。
- **本地面板与用量可见**：运行 `baton ui` 打开本地配置与效能洞察面板（模型池拖拽编排、代理配置、并发能力探测、每日趋势图、**模型供应商**与**插件管理**标签页、系统设置与「关于」环境信息页）；通过 `observe` 汇总宿主报告的观察记录。实际节省取决于任务、所选模型和宿主提供的上下文。
- **内置 MR/PR 代码审查**：运行 `baton mr [url]` 打开本地代码审阅工作台，支持 GitLab MR 与 GitHub PR、4 阶段多引擎 CR 漏斗、本地 git 精确 diff 与 Markdown 审阅文档导出。

## 安装

需要 Node.js **22.5+**，以及支持原生子 agent 执行的宿主。目前捆绑支持 **Codex** 和 **Antigravity**（`agy` CLI 与 Antigravity App；精确模型派工通过原生 `swarm` 工具执行，模型目录发现需要 `agy` 在 `PATH` 中或配置 `BATON_AGY_PATH`）。

```bash
npm install -g @zhouliuya/openbaton@latest
baton --version
```

### 升级

```bash
npm install -g @zhouliuya/openbaton@latest
baton update
baton --version
```

`baton update` 刷新 Baton 管理的 skill 和捆绑适配器文件，保留已配置的模型池。它本身不会升级 npm 包。

正式版本通过 GitHub Actions 自动发布到 npm，并附带构建来源证明。参见 [npm 包](https://www.npmjs.com/package/@zhouliuya/openbaton)和[发布工作流](https://github.com/lilinxiong/openbaton/actions/workflows/publish.yml)。

## 快速开始

以 Codex 为例，先初始化 Baton 并查看可用模型：

```bash
baton init --cli codex
baton models --host codex
```

从目录中选择真实模型 ID，配置实现任务的模型池：

```bash
baton config --cli codex --implementation-model MODEL_ID --enable
```

将 `MODEL_ID` 替换为选中的 ID。按需使用 `--execution-model` 配置执行既定步骤的模型，用 `--investigation-model` 配置调查未决问题的模型，用 `--review-model` 配置代码审查与变更验收的模型。每种工作方式有独立且有序的模型池，选择不会跨组回退。在终端运行不带 `--cli` 的 `baton config` 可交互选择。

然后在 Codex 对话中显式调用，例如：

```text
$baton 按已确定的方案实现 src/parser.ts 的输入校验。
保持公共 API 不变，并验证异常输入的处理。
```

将任务和文件路径换成你自己项目中的内容。宿主会准备限定范围的任务说明、启动原生 worker 并检查结果。

## 工作方式

Baton 选择精确的模型路由并输出结构化 handoff，由当前宿主通过原生子 agent API 执行。`baton spawn` 只准备 handoff，返回 `spawned: false`，自身不会启动 worker。

安装的 skill 仅在显式调用时启用。小任务交给一个 worker，独立任务可通过 `spawn --briefs FILE` 一起准备。宿主决定并发度并协调重叠写入；任务范围是提示词约定，不是文件系统沙箱。

主 agent 通过 `--effort` 为任务选择推理强度，省略时保留宿主默认值。Worker 除 `completed`、`blocked`、`failed` 外，还可回报 `checkpoint`、`needs_decision`、`stalled` 等早停状态。`status` 展示已记录的结果，不代表 worker 的实时状态；`observe --file FILE --json` 汇总宿主报告的用量。

## 执行期早停与越界守卫

为了避免 worker 因理解跑偏、越界修改或陷入报错死循环而白白消耗大量 token 与时间，Baton 提供两层互补的止损机制：

### 1. Brief `guardrails` 与早停状态协议

在 worker brief JSON 中可选配置 `guardrails` 字段：

```json
{
  "guardrails": {
    "checkpoint": "before-write",
    "maxRetries": 2,
    "maxFiles": 8,
    "maxDiffLines": 400,
    "stopOnScopeDrift": true,
    "stopConditions": [
      "发现已有接口签名与已定决策矛盾时立即停止"
    ]
  }
}
```

- **分级使用策略**：小型 `execution` 或 `read-only` 任务保持一轮直出（不加 `before-write`）；中型或多文件 `implementation` 写入任务开启 `checkpoint: "before-write"`，要求 worker 动手前先汇报 3~5 行变更计划并等待主 agent 确认；高风险探索性任务建议先派只读 `investigation` 出方案，拍板后再派 `execution` 写入。
- **6 态返回结果**：支持 `completed`、`checkpoint`（写前等待确认）、`needs_decision`（越界或前置假设冲突）、`stalled`（连续修复失败熔断）、`blocked` 与 `failed`。`baton record --status ...` 和 Insights 均完整兼容这 6 种状态。在 Antigravity（`agy`）中，主 agent 可对等待态 worker 发送增量纠偏消息，或在严重跑偏时直接通过 `swarm kill` 止损。

### 2. 零 Token 确定性越界守卫（`baton guard`）

通过纯本地 git 检查校验当前工作区改动是否偏离 brief，不消耗任何 LLM token：

```bash
baton guard --brief brief.json --cwd . --base HEAD --json
```

`baton guard` 会检查工作区改动、暂存区 diff 与未跟踪文件，检测 4 类违规：
- `read_only_violation`：`mode` 为 `"read-only"` 时产生了文件修改
- `out_of_scope`：修改了 `brief.scope` 之外的文件（支持精确路径、目录前缀与通配符）
- `max_files_exceeded`：改动文件数超过 `guardrails.maxFiles`
- `max_diff_lines_exceeded`：累计增删行数超过 `guardrails.maxDiffLines`

无违规时退出码为 `0`，存在违规时退出码为 `2`（并在 stdout 输出完整 JSON 详情），便于在 Hook、worker 自检或主 agent 抽检时直接阻断。

## Agent Trace

在 **Agent Trace** 中查看通过 OpenBaton 通用 Agent 入口执行的 Codex、Claude Agent SDK 和 Google ADK 调用。每次执行单独记录，覆盖供应商测试、代码审查等场景。选中会话后，可按工具名、事件类型或状态筛选。排查超时时先看 `run.end`，再对比 SDK 工具调用（`tool.*`）和本地工具执行（`mcp.*`）的耗时。

左侧按本地日期、供应商、模型逐层展示会话。会话标题会结合任务阶段和可用的合并请求、文件名等信息。输入标题、Trace ID 或已记录的 SDK 会话 ID，匹配的分组会自动展开。在「会话详情与导出」中可以复制完整 ID。

L1 预筛会让模型在同一次响应中为这批变更起名。标题返回前，先显示文件范围。模型未提供标题也不影响预筛结果。完成后，可用生成的标题或文件名搜索对应的 Trace。

在审阅漏斗中，点击带 **Trace** 的请求行，即可在弹窗中查看实时轨迹。并发请求各有独立入口，包括 L1 补漏。展开已完成的请求可回看之前的调用，按 Esc 返回漏斗。弹窗和 Agent Trace 页面共用同一个查看器。

时间线会跟随运行中的新事件。点选时间条或事件可查看详情，恢复跟随后回到最新位置，较早记录按需加载。从审阅规划面板点击 **Trace**，可以分别检查 SDK 返回、规划校验和保存结果。新草稿缺少依赖列表时按空列表处理。同一文件分给多个任务时，首次分配保留主审权，后续任务将其用作上下文。两类修复都会记录在轨迹中。漏审文件、无效引用、空任务和循环依赖仍会导致校验失败。

```bash
baton ui --tab traces
baton trace list --json
baton trace export <id> --format jsonl --output run.jsonl
baton trace export <id> --format perfetto --output run.trace.json
```

将 `<id>` 替换成列表中的 UUID。省略 `--output` 时输出到终端，指定文件时不会覆盖已有文件。JSONL 保留带时间戳的事件，时间线 JSON 可在 Perfetto 中打开。

默认开启记录，启动进程前设置 `BATON_TRACE=0` 可关闭。文件保存在 `~/.baton/traces/`，可包含提示词、可见回复、工具参数与结果，以及 SDK 提供的用量、重试和错误信息。记录器会遮蔽已知凭据并排除内部推理块。**分享前请检查文件**，其中仍可能包含源码、业务数据和未识别的敏感信息。

单次最多记录 256 MiB，丢弃或截断情况可查看 `run.end`。下次执行时按 100 份和 1 GiB 的目标清理历史，保留近期未结束的记录。进程意外退出也可能导致缺少结束事件。由外部宿主接手执行的子任务和未接入审阅速度采样的普通模型 API 请求不经过此记录器。

## 本地配置与效能面板（Web UI）

运行以下命令打开本地配置中心与效能洞察面板：

```bash
baton ui [--tab mr|providers|plugins|insights|traces|settings|about] [--mr <url>]
# 或
baton config --ui
```

- **效率概览（Insights）**：展示卸载调度次数、主上下文隔离度、Worker 实际用量与缓存命中率、等效旗舰节省估算、每日趋势交互图表（基于 `uPlot`）、模型用量排行，以及可展开的 Root → Worker 调度记录树。
- **Agent 工作台**：支持 **Antigravity**、**Codex** 等已接入宿主的模型目录搜索与刷新、4 类工作模式池（`execution` / `implementation` / `investigation` / `review`）拖拽与快捷编排、最大并发数配置与实时并发探测，以及按宿主自定义或继承代理。
- **模型供应商（`--tab providers`）**：集中管理第三方 API 供应商（内置 **DeepSeek**、**Kimi (Moonshot)**、**Xiaomi MiMo**、**OpenAI**、**Anthropic**、**Gemini** 与**自定义**预设），API Key 以 `0o600` 权限本地保存于 `~/.baton/mr-secrets.json`，支持连通性测试、拉取模型池、5 类工作模式（`execution` / `implementation` / `investigation` / `review` / `triage`）按优先级分配、全局启停开关，以及余额/额度实时查询（支持 DeepSeek、Kimi、Xiaomi MiMo）。每个供应商的 API 请求均可独立选择跟随全局代理（默认）、自定义代理或强制直连。自定义模式需填写与端点协议（HTTP 或 HTTPS）匹配的代理地址或 ALL Proxy，选填 NO_PROXY 可指定绕过代理的直连目标。
  使用自定义 Anthropic 网关时，基础 URL 应包含版本号（例如 `https://example.com/anthropic/v1`）。Baton 会追加 `/models` 或 `/messages`。认证请求头默认为 `x-api-key`。如网关要求 Bearer 认证，请选择 `Authorization: Bearer`（`anthropic_auth = "bearer"`），在 API Key 中填写不含前缀的令牌。
  **回退到 3.1 或更早版本** 时，旧版会忽略供应商代理配置，保存时可能丢弃该配置。先停止当前 UI，为所有旧版命令指定独立的 HOME（例如 `HOME="$HOME/baton-3.1" /path/to/3.1/baton init`）。3.0 保存时还会丢弃 `anthropic_auth`。恢复新版后使用原 HOME。
- **插件管理（`--tab plugins`）**：管理外部 AI 代码审阅插件（当前内置 **CodeRabbit Review**，`coderabbit --agent`），支持 CLI 安装、更新、健康检查、卸载、OAuth / API Key 登录与切换账号、免责声明确认，以及默认拒绝的双重确认 Git 域名白名单。
- **系统设置与关于页**：支持外观（跟随系统 / 浅色 / 深色）、语言（`简体中文` / `English`）与全局代理配置；**「关于」**页展示版本与协议、本机配置与日志目录（一键复制与在 Finder 中打开）、`baton` CLI `PATH` 检测、运行时环境、已接入宿主适配器以及更新/卸载命令。
- **原生独立窗口**：在 macOS 26 及以上版本，`baton ui` 使用原生 WKWebView 窗口，支持原生 Liquid Glass 标题栏和双击缩放。本地构建需要 Swift 6.2 或更高版本、Swift Package Manager 及 macOS 26 或更高版本 SDK。构建时，SwiftPM 按 [Package.resolved](templates/macos-app/Package.resolved) 锁定的版本从 GitHub 下载尚未缓存的依赖。后续启动会复用已编译的应用。原生应用不可用时，`baton ui` 会查找 Chromium 内核浏览器，以独立的 `--app` 窗口打开。CLI 自更新成功后若原生应用刷新失败，CLI 升级仍然成功并显示警告。可以使用 `baton ui` 访问界面，或在受支持的系统上运行 `baton app install` 重试安装原生应用。

### MR/PR 代码审查（`baton mr`）

直接打开内置代码审阅工作台：

```bash
baton mr [url] [--browser PATH] [--port PORT] [--foreground] [--server-only] [--auto-shutdown]
# 或
baton ui --tab mr --mr <url>
```

- **风险审阅。** 新用户默认使用经典审阅。审阅和裁决引擎均使用 API 密钥时，可在顶部手动开启风险审阅。此模式可能漏掉跨文件问题。已保存的偏好和续审模式保持不变。
  本地规则先过滤变更，再由审阅引擎将相关补丁分批初审，初审不调用工具。复杂变更会分成较小批次，并附上关联补丁片段。系统也会对初审未发现问题的文件进行抽查，重点核对状态变化。配置 Agent 后，多文件或多疑点组直接交给 Agent。单一疑点可先用最多一半的组内时间检查已有证据，仍未解决时连同缺失的事实一起交给 Agent。Agent 按需通过 `collect_evidence` 等工具只读查询代码快照。核验时对照原始变更检查引用行。最终裁决按主题汇总候选问题，逐条核对问题 ID。风险模式跳过独立的 AI 预筛和规划请求。
  从发起审阅请求开始计时，包含排队和重试。普通 MR 预算为 10 分钟，达到 100 个文件、3,000 行增删或 500 KiB 补丁中任一条件时为 15 分钟。最后 20% 时间预留给裁决。超时后保留已保存的结果，可手动续审。请一并查看待核验疑点和未覆盖文件，未完成的审阅不会更新成功基线。
- **展开上下文**。本地具备新旧两个版本的源码时，双栏和单栏默认在每个改动块上下各显示最多 10 行未修改的代码。可继续向上或向下每次展开 10 行，也可按 `U` / `D` 操作最近的可见上方 / 下方展开按钮。文件标题栏可分别复制当前路径和重命名前的路径。
- **搜索当前改动**。按 `/` 搜索文件名、驼峰缩写和路径。用空格分隔多个关键词时，路径需同时包含各词。切到「变更行」可搜索已加载 Diff 中的新增和删除行，最多显示前 2,000 条。按 ↑/↓ 选择，Enter 打开匹配项，Esc 恢复目录树。
- **专用审阅工作区**。将 `mr.workspace_dirs` 设为审阅专用目录。打开 MR 时先核对远端版本，展示缓存或远端改动。后台复用匹配的仓库，找不到时优先通过 SSH 克隆到第一个目录。工作区干净且没有分叉提交时，自动切到源分支并快进到已核对的 MR 提交，拉取 Git LFS 文件，并渲染 README 中的 Markdown 初始化说明，不自动执行项目脚本。就绪后自动用同一版本的本地 Diff 补齐远端预览缺失的改动。搜索结果显示改动类型和增删行数。刷新可获取新提交。留空可关闭自动准备。
- **评测。** 运行 `bun run benchmark:review --suite quick20 --strategy risk --smoke --out /tmp/review-smoke` 即可离线验证[固定 20 题代码审阅评测](benchmarks/code-review-benchmark/README.md)。策略可选 `classic` 或 `risk`。将 `--smoke` 换成 `--engine provider:<id>` 会调用真实模型并可能产生费用。校验通过的内置公共题库无需修改主机白名单，自定义输入仍检查白名单。报告包含耗时、Token、请求次数和质量指标。指定原始输出目录并使用 `--report-only` 可离线补充裁决或比较基线。 启用了 Agent 的供应商可通过 `--suite quick20 --strategy risk --replay` 回放仓库。15 个公开 PR 的源码直接存放在仓库中，5 道 Kotlin 合成题单独统计。添加 `--baseline /path/to/diff-only/report.json` 可生成逐题对照。
- **GitLab 与 GitHub 工作台**：兼容 GitLab MR（`gitlab.com` 与自建实例）及 GitHub PR（`github.com` 与 GitHub Enterprise），支持渐进式 NDJSON 加载、可选本地 git 仓库匹配（精确 diff、按需 LFS 展开与 `git pull --rebase` 分支对齐）、树形/平铺文件列表、Split/Unified 双视图与行内高亮、Diff 字号调节（`11–22px`）、12 项自定义快捷键，以及持久化到 `~/.baton/mr-review.sqlite` 的 SHA-256 增量刷新与断点缓存。
- **跨提交增量审阅**。首次覆盖整个 MR。刷新时，若本地有两次提交，工作台会比较上次完成审阅的 HEAD 和当前 HEAD。变更文件按当前 MR 的完整补丁审阅，未变文件即使补丁格式变化也能复用兼容结果。无法在本地比较时，按补丁指纹匹配。缺失结果或配置变化可能触发补审。漏斗分别显示本轮需审和完全复用的文件数。交叉审阅时，所有有待审文件的可用引擎同时启动。旧配置 `mr.max_concurrency` 不再限制单文件或整轮审阅。
- **重试失败引擎**。整轮交叉审阅中，某个引擎失败时，可以在该引擎旁点击**重试**。其他引擎继续运行，已成功的文件保留，只补审该引擎尚未完成的文件。整轮结束后也可在当前审阅页面重试。
- **风险筛选、评论与断点续审**：提供 `P0`/`P1`/`P2` 风险角标与筛选（`全部` / `有风险` / `无风险`）、**下一风险**跳转、行级/Hunk/文件评论与一键采纳 AI 发现（自动同步至本地 `.md` 审阅文档并支持复制 **Agent 修复 Prompt**），支持真实取消审阅、断点继续审阅以及配置漂移检测后的**更新审阅**（增量复用已有结果并自动清理已修复问题）。
- **鉴权方式**：`OpenBaton.app` 提供内置浏览器登录窗口（`WKWebView` + `WKHTTPCookieStore`），按域名捕获 SSO/会话 Cookie 并以 `0o600` 权限保存在 `~/.baton/mr-secrets.json`（绝不写入 `config.toml`），同时支持回退到 `gh`、`glab` 或环境变量 token。
- **4 阶段多引擎 CR 漏斗**：
  1. **总计（Total）**：展示完整变更文件范围，并提供可点击的 4 阶段漏斗与引擎实时状态面板。
  2. **预筛过滤（`L0` + `L1`）**：**L0** 以零 token 成本确定性筛除纯移动、路径/import 迁移、纯文档/注释、lockfile/生成物/二进制及 0-hunk 改动；**L1** 可选在 L0 剩余文件上增量运行轻量 `triage` 模型（支持自定义剔除指令），并严格 fail-open 确保不漏掉真实代码（关闭全部 L2 引擎时也支持仅运行预筛漏斗）。
  3. **L2 深度 CR**：在真实代码文件上按**交叉审查**（并行）或**负载均衡 / 故障转移**模式运行已启用引擎，支持统一追加**全局审阅 Prompt**，可同时组合内置 **Antigravity** 与 **Codex**（复用 `review_models`）、**全局模型供应商**、**CodeRabbit Review** 插件及按需添加的**本地 CLI / Skill** 引擎（含一键 **Gemini API CLI** 预设或自定义命令并自动继承代理）。所有第三方云端引擎（CodeRabbit、L1 分诊与 L2 API 供应商）共用**默认拒绝的 Git 域名白名单**与免责声明防护。
  4. **最终汇总裁决（Final Synthesis）**：可选在深度 CR 检出风险的文件上运行可配置综合引擎（默认 **Codex**，也可切换为任意已启用引擎/供应商），结合 diff 上下文交叉核验各引擎发现、过滤误报并裁决最终 `P0`/`P1`/`P2` 风险等级。

### 按代码关系规划审阅批次

同时启用预筛和规划后，L1-A 分批发送完整补丁。初始并发为 5，响应快时最多升至 10，遇到限流或高负载时放慢。失败分段单独重试，缺少证据的文件保留给深度审阅。进度面板显示预计请求数、并发和剩余时间。

刷新已保存供应商的模型列表时，会记录供应商返回的容量。缺失的限制按接口地址和完整模型 ID 查找随包内置的 [models.dev](https://models.dev/api.json) 快照。未知模型从保守预算起步。查询完全在本地进行，不改变模型选择。维护者可用 `node scripts/update-model-limits.mjs` 刷新快照。

L1-B 设置会显示内置规划提示词。可直接编辑分批策略，也可恢复默认。模型用本次请求中的短编号引用文件，OpenBaton 在保存计划前将编号还原为仓库路径。系统始终校验文件覆盖、批次依赖和输出格式。

AI 预筛、审阅规划、深度审阅、最终裁决和评论复核都会显示模型输出速度（tok/s）。计时从首次输出开始。按流式 UTF-8 字节数估算的速度标有 ≈。命中缓存或一次性返回完整结果时，无法测量流式速度。

审阅规划还会显示当前阶段、已耗时、最近响应时间、已接收字符数和动态进度条。OpenBaton 不设规划空闲超时或总时限，你可以手动取消。规划失败后，在审阅漏斗中点击 **重试规划** 可复用预筛缓存，规划完成后继续深度审阅。若缓存不完整或已失效，请先点击 **更新审阅**。

在 MR 设置中开启 L1 预筛和审阅规划，分别选择轻量提取模型、规划供应商和规划模型。L1 分段覆盖未命中缓存的完整补丁，不确定的文件保留给深度审阅。规划模型按契约、调用关系、优先级和依赖分批，L2 深度审阅和最终综合共用计划。更新时复用仍有效的文件结果。未改动的调用方只作上下文，用来判断改动行新引入的风险。

每个计划批次最多主审 8 个文件。拆分较大的任务时，OpenBaton 优先把 L1 识别出的符号和调用方放在一起。使用供应商的深度审阅会并行执行已满足依赖的批次，并共享供应商的并发额度。审阅计划会标出所有正在运行的批次。升级后首次审阅会重新生成旧版计划。

新计划遗漏不超过 3 个文件且占比不超过 5% 时，OpenBaton 会为每个遗漏文件单独安排审阅。补齐后仍须通过覆盖范围和依赖校验。

某批次失败后，其他独立批次仍会继续。所有就绪批次执行完毕后，系统会对可重试批次中尚未完成的文件集中补审一次。依赖该批次的任务会等待前置批次全部成功。最终会汇总仍然失败和因依赖受阻的批次。

使用同一 Baton 数据目录的其他本地进程开始审阅同一提交时，审阅页也会显示运行状态，结束后刷新已保存的结果。同一 MR 同时只能运行一次完整审阅。

深度审阅按批次梳理调用关系，按文件保存结论。同一进程中，后续批次可以引用相同 MR、仓库和基准与目标提交下，之前成功查询得到的相关代码行、路径和行号。每次最多附加 14 行、4 KiB。引用的代码只作证据，模型仍需核对本次变更。

审阅优先使用目标文件和计划提供的上下文。OpenBaton 会建议检索的模块路径，不同行段可复用同一版本的文件内容。相同类型的全仓字面量搜索会在 250 毫秒内合并，单条全仓字面量查询也会等待这段时间。同一进程可复用同一 MR、仓库和版本下的只读 Git 查询结果。Agent 返回完整、有效的逐文件结论后即可保存，继续审阅时复用仍有效的结果。若模型尚未给出文件结论，仍需重审该文件。Codex 内置的无参资源和模板枚举返回空列表时，审阅会继续。如果隔离运行的 Codex SDK 在执行前拒绝了不支持的调用，模型可以修正请求后继续。拒绝事件会记录在 Trace 中，不计入审阅结果。实际 MCP 操作仍须使用获准的服务和工具。

在供应商设置中，**最大并发数**（`max_concurrency`）默认为 3。使用同一 Baton 主目录的进程按供应商 ID 共享额度，覆盖各模型、各 MR、不同审阅阶段和供应商探测、模型列表、余额及配额请求。例如 Kimi 设为 5、MiMo 设为 3 时，两者分别最多同时执行 5 次和 3 次调用。一次 Agent 任务从开始到结束占用一个名额，内部工具调用不额外占用。排队可取消，下调上限时已开始的调用可正常结束。

审阅 Agent 不再因工具调用达到 24 次而中止。审阅面板显示工具调用次数、正在执行的工具和耗时。累计耗时是各次工具耗时之和，并行执行时可超过实际经过时间。Baton 在 `~/.baton/logs/review-tools.jsonl` 记录本地审阅工具的开始和结束事件、调用标识、引擎、阶段、耗时及成败，文件达到 1 MiB 后轮转并保留一份备份。日志不保存工具参数、源码、模型输出或密钥。

在供应商设置中可为规划和深度审阅选择 `agent_runtime`。Responses 对应 `codex`，Anthropic Messages 对应 `claude`，Gemini 对应 `google`。网关需要支持所选 SDK 的工具调用，当前要求直连。**测试 Agent** 会保存供应商配置，并用指定模型读取临时 Git 仓库中的测试文件，可能产生 API 费用。原有 API 和 CLI 入口保留，轻量提取继续使用常规模型连接。

本地仓库和固定提交可用时，Agent 可以通过只读 MCP 工具查询已跟踪的源码、差异和历史。MR 之外的相关源码也可能发给已获准的审阅供应商。没有本地快照时，Agent 仅使用已提供的材料。审阅规划默认关闭，开启后需要明确选择规划模型，规划失败会在审阅面板显示。

## 文档

- [使用指南](docs/guide.zh.md)：工作方式、任务说明、批量选模和观察记录。
- [入门 walkthrough](samples/getting-started/README.zh.md)：隔离运行的模拟适配器示例。
- [适配器约定](samples/manifest-example/)：接入其他宿主。

## 本地开发

在源码目录中，安装 Bun 后运行：

```bash
bun install --frozen-lockfile
bun run check        # 同时检查 src/ 与 ui/ 的 TypeScript 类型
bun run build        # 编译 CLI/lib（tsc）+ 构建 Web UI（vite build -> dist/ui/）
bun run test         # 类型检查 + 全量单元测试
bun run baton -- --help
bun samples/getting-started/walkthrough.mjs
```

如需仅重新构建 Preact + uPlot 前端产物，可运行 `bun run build:ui`。walkthrough 在临时 HOME 中运行 `init`、`config`、`models`、`match`、`spawn`、`record` 和 `status`，不会执行付费模型调用。

## 许可证

[MIT](LICENSE)
