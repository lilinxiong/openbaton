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
- **本地面板与用量可见**：运行 `baton ui` 打开本地配置与效能洞察面板（模型池拖拽编排、代理配置、并发能力探测、每日趋势图、系统设置与「关于」环境信息页）；通过 `observe` 汇总宿主报告的观察记录。实际节省取决于任务、所选模型和宿主提供的上下文。
- **内置 MR/PR 代码审查**：运行 `baton mr [url]` 打开本地审查工作台，支持 GitLab MR 与 GitHub PR、多引擎交叉审查、可选本地 git 精确 diff 与可配置的最终综合建议。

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

## 本地配置与效能面板（Web UI）

运行以下命令打开本地配置中心与效能洞察面板：

```bash
baton ui
# 或
baton config --ui
```

- **效率概览（Insights）**：展示卸载调度次数、主上下文隔离度、Worker 实际用量与缓存命中率、等效旗舰节省估算、每日趋势交互图表（基于 `uPlot`）、模型用量排行，以及可展开的 Root → Worker 调度记录树。
- **Agent 工作台**：支持 **Antigravity**、**Codex** 等已接入宿主的模型目录搜索与刷新、4 类工作模式池（`execution` / `implementation` / `investigation` / `review`）拖拽与快捷编排、最大并发数配置与实时并发探测，以及按宿主自定义或继承代理。
- **系统设置与关于页**：支持外观（跟随系统 / 浅色 / 深色）、语言（`简体中文` / `English`）与全局代理配置；**「关于」**页展示版本与协议、本机配置与日志目录（一键复制与在 Finder 中打开）、`baton` CLI `PATH` 检测、运行时环境、已接入宿主适配器以及更新/卸载命令。
- **原生独立窗口**：在 macOS 上自动编译原生 WKWebView 窗口壳，支持与深浅主题一致的透明标题栏及整条标题栏双击缩放/全屏；其他平台以独立浏览器 `--app` 窗口打开。

### MR/PR 代码审查（`baton mr`）

直接打开内置代码审查工作台：

```bash
baton mr [url]
# 或
baton ui --tab mr --mr <url>
```

- **支持 GitLab 与 GitHub**：兼容 GitLab MR（`gitlab.com` 与自建实例）及 GitHub PR（`github.com` 与 GitHub Enterprise），支持可选本地 git 工作区精确 diff 与 LFS 展开、压缩目录树、Split/Unified 双视图与行内高亮，以及持久化到 `~/.baton/mr-review.sqlite` 的 SHA-256 增量刷新。
- **鉴权方式**：`OpenBaton.app` 提供内置浏览器登录窗口（`WKWebView` + `WKHTTPCookieStore`），按域名捕获 SSO/会话 Cookie 并以 `0o600` 权限保存在 `~/.baton/mr-secrets.json`（绝不写入 `config.toml`），同时支持回退到 `gh`、`glab` 或环境变量 token。
- **多引擎审查与设置**：提供独立总开关，支持同时勾选多个审查引擎——包括内置 **Antigravity** 与 **Codex**（直接复用 Baton 的 `review_models`，不修改其 Agent 规则）、按需添加的本地 CLI / Skill 引擎（内置一键 **Gemini API CLI** 预设以及自定义 CLI/Skill 命令，默认自动继承全局代理或 macOS 系统代理）以及自定义 API Key 引擎（内置 **DeepSeek**、**Kimi**、**Gemini**、**OpenAI**、**Anthropic** 预设），并可在**交叉审查**模式（在每个 hunk 下展示各模型意见并生成默认由 Codex 汇总、可自定义引擎的最终综合建议）与**负载均衡**模式之间切换。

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
