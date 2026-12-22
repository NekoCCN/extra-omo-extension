# Extra OmO Extension

[English](README.md) | 简体中文

为 [OmO Native](https://omo.dev/) 提供 **九个扩展**：整理终端侧栏、复用提示词、调整模型路由、按对话暂停记忆，还能把外部 ACP agent 派进 OmO 的 Task 和 DAG。

[安装](#install) · [功能卡片](#features) · [Web 兼容性](#web) · [ACP 配置](#acp) · [CLI 与 RPC](#interfaces) · [测试](#tests)

**当前目标：Native 5.1.164。** 普通安装只加载扩展，不修改 Native。若要通过 ACP **派发任务**，需另用精确匹配的 `omo-ai` 5.1.164 npm 包构建 overlay。仍兼容已校验的 5.1.108 包。

<a id="install"></a>
## 安装

```sh
omo install git:github.com/NekoCCN/extra-omo-extension
```

重启 OmO，或在空闲会话里运行 `/reload`，就能加载 [`package.json`](package.json) 里的扩展。外部派工和单对话记忆开关都需要下文的暂存运行时。

只想开一个扩展？在 `settings.json` 的包配置里填它的路径：

```json
{
  "packages": [
    {
      "source": "git:github.com/NekoCCN/extra-omo-extension",
      "extensions": ["extensions/agent-detail-style/index.js"]
    }
  ]
}
```

已经手动装过的扩展，保留一份就好。

<a id="features"></a>
## 功能卡片

以下配图是操作示意，不是界面截图。

### 任务与后台

![紧凑侧栏中的 AGENTS 和 BACKGROUND，以及可滚动的子代理详情](docs/images/tasks.svg)

| 扩展 | 在 Native 中试一试 |
| --- | --- |
| [`agent-detail-style`](extensions/agent-detail-style/index.js) | 点开原生 **AGENTS** 链接，在固定大小的弹窗内滚动；长回复和工具组可独立展开或折叠。 |
| [`sidebar-density`](extensions/sidebar-density/index.js) | 压缩工具和 TODO 行，显示最多八个子代理；从 **BACKGROUND** 查看 shell 任务和监控，也可用键盘打开 `/actions`。 |

### 模型路由与 ACP

![Task 或 DAG 节点可以走原生模型路由，也可使用显式 ACP 绑定](docs/images/routing.svg)

| 扩展 | 在 Native 中试一试 |
| --- | --- |
| [`subagent-model`](extensions/subagent-model/index.js) | 用 `/subagent-model` 新建或编辑原生角色与分类路由、管理 ACP 绑定和 Thinking，或查看已托管的外部角色默认模型。 |
| [`acpagent` → `/acp-model`](docs/interfaces.md#acp-model) | 搜索后端已通告的「模型列表」、设置直接角色默认模型、启停后端或执行预检和确认后验证；也可用只读工具 `acp_models` 查找精确派发引用。 |

### 提示词与上下文

![提示词注入时机和模型级自动压缩阈值示例](docs/images/context.svg)

| 扩展 | 在 Native 中试一试 |
| --- | --- |
| [`prompts`](extensions/prompts/index.js) | 用 [`/prompts`](#管理提示词) 保存可复用指令，选择应用时机。 |
| [`auto-compact`](extensions/auto-compact/index.js) | 用 `/auto-compact` 查看上下文占用，预览、保存或恢复模型级阈值；调整阈值并不会立即压缩。 |

### 会话模式与 Herdr

![三种实时切换模式、四种独立启动模式与 Herdr 专用主题](docs/images/modes.svg)

| 扩展 | 在 Native 中试一试 |
| --- | --- |
| [`planning-guide`](extensions/planning-guide/index.js) | 用 `/mode` 切换 **OmO**、**Standard**、**Bot**；用 [`omo-session --session-mode <mode>`](docs/interfaces.md#restricted-session-modes) 独立启动 `liner`、`chat`、`pure`、`purechat`。 |
| [`herdr-status`](extensions/herdr-status/index.js) | 在 Herdr 终端 pane 内应用已安装的 `sakura-nocturne`，不用斜杠命令或 RPC，也不会修改全局主题。 |
| [`session-memory`](docs/interfaces.md#session-memory) | `/session-memory off` 只暂停当前对话的长期记忆，`status` 查状态，`on` 恢复。需配套暂存运行时。**不是无痕模式**：聊天记录仍会保存。 |

<a id="web"></a>
## OmO Web 兼容性

OmO Web **0.1.42** 有独立的浏览器界面，通过结构化 Native 接口调用已加载的 Extra 命令，不会把终端侧栏、弹窗或主题搬进浏览器。

| Web 入口 | 可用能力 |
| --- | --- |
| **输入框 → 选项 → 提示词库** · **会话管理 → 运行设置** | 管理提示词、切换三种实时模式；四种受限模式只显示终端启动提示。 |
| **运行详情 → 概览** | 查看或修改 Extra 的模型级压缩阈值。上下文组成采样、会话级自动压缩开关和手动压缩属于 Web／Native 一方功能。 |
| **运行详情 → 子代理／后台** | 用 Web 自己的视图查看任务、对话记录及后台工作；不复用 TUI 的紧凑侧栏、折叠弹窗或后台预览控件。 |
| **运行详情 → 子代理／能力／DAG** | 管理路由、ACP 绑定与后端；只有兼容的 staged runtime **和** manifest 都已加载，才能派发 ACP 或混合 Native／ACP DAG。能管理不代表能派发。 |
| **仅限终端** | Herdr 主题、独立受限启动、CLI 脚本、供应商凭据，以及 ACP 后端安装／登录、生成 manifest 和构建 overlay。若有 Herdr 快照，Web 仅只读显示连接状态。 |

Web 可复用通过校验的 Extra 检出；缺包时也可尝试安装其固定审核版本 `ffc0bcc`，但这不保证拿到 Extra 的最新修改或匹配的 ACP 运行时。可用条件、忙碌限制和运行时设置见 [Web 集成指南](https://github.com/NekoCCN/OmO-Web/blob/a2f9cd96816f65857535a088a020d423bab9932c/docs/extra-omo-extension.md)，也可查看 [ACP 路由](https://github.com/NekoCCN/OmO-Web/blob/a2f9cd96816f65857535a088a020d423bab9932c/docs/images/readme-acp-routes.webp)和[后台任务](https://github.com/NekoCCN/OmO-Web/blob/a2f9cd96816f65857535a088a020d423bab9932c/docs/images/readme-background-jobs.webp)的真实截图。

Web 指南的集成证据基于 Native 5.1.99；更早未改动的 Web 0.1.23 读取原生日志也是历史验证，不代表已验证更新版本的所有搭配。

## 管理提示词

打开 `/prompts` 新增或编辑提示词。新条目默认关闭；开启后，可选「会话首轮和每次压缩后的第一个正常回合」或「每个正常回合」。关闭保留正文和注入时机，删除需要确认。

`/prompts` 和 `planning-guide` 可以独立加载。`/mode` 仍控制内置规划指引，不会改变你保存的提示词。机器调用见 [RPC 示例](docs/interfaces.md#prompt-library)。

Standard 使用简短的任务提示。[规划提示](docs/interfaces.md#configuration-operations)要求模型先调查并交付计划，**不会限制写入权限**。只读工作请独立启动 `chat` 或 `purechat`。在支持的压缩分支里，三种实时模式能补充最多三条符合条件的近期用户原话摘录及有限的任务状态。历史记录不构成授权。补充机制跳过暂停记忆的时段，不删除日志，也无法重建全部早期要求。

<a id="acp"></a>
## 把 ACP agent 当子代理派工

[Agent Client Protocol](https://agentclientprotocol.com/) 兼容层把外部 agent 接到 OmO 的任务管理器里。可以直接起一个 Task，也能把它放进 DAG。任务状态和结果由 OmO 管，子代理的对话归到发起任务的会话下。

ACP v1 会记录实际调用的工具和后端上报的成败。还没出结果的调用就显示没有结果。ACP v2 目前记录能归到本轮的文本。日志不写私有思考、原始工具参数或输出。

先照[桥接指南](extensions/external-subagents/README.md)准备受信任的适配器和 manifest。把仓库克隆到本地后，用已安装的 `omo-ai` **5.1.164** npm 包构建独立的 overlay：

```sh
bun extensions/external-subagents/stage.js /absolute/path/to/omo-ai /absolute/new/overlay
OMO_EXTERNAL_SUBAGENTS_MANIFEST=/absolute/path/manifest.json bun /absolute/new/overlay/bin/omo.js
```

`stage.js` 复制前会校验包版本和任务模块的哈希。想切回原版，直接用原来的 `omo` 启动。通用适配器默认使用 `permissionPolicy: "deny"`，供应商凭据和配置由你自己提供。

使用 `/acp-model`（已包含在 `package.json`）管理 manifest 中的 ACP 后端并执行健康探测。

使用 `/acp-model` 与 `/subagent-model` 时的关键边界：

- **manifest 后端开关与原生角色注册相互独立：** `/acp-model` 的启用/禁用只写入 ACP manifest 的 `disabledBackends`，不会修改原生 OmO 配置（`omo.json`）中的角色注册。被禁用的后端仍保持注册，直接外部角色以及绑定到该后端的原生角色/分类会直接 fail-closed，而不会回退到原生模型路由；`/subagent-model` 禁止新建指向已禁用后端的绑定，但仍允许查看或清除已有绑定。
- **直接角色默认模型、显式绑定与单次派发覆盖相互独立：** `/acp-model` 设置的是直接外部角色（`external-*`）的默认模型（`managedModels`）；原生角色和分类的显式 ACP 绑定（`roleBindings` / `categoryBindings`）单独在 `/subagent-model` 中管理。要在单次 Task 或 DAG 节点上为 ACP 路由目标（直接外部角色、已绑定原生角色或已绑定原生分类）临时指定模型，可传入 `model: "acp:<external-role>/<exact-model-id>"`（可通过 `/acp-model`「模型列表」、`action: "models"` 或只读工具 `acp_models` 查询精确引用）；它保留模型 ID 中的斜杠、切换不同模型时自动丢弃原绑定的 Thinking、不改动默认配置、不写入 manifest 也不注册进 `/model`，并在后端禁用、未绑定、适配器不支持或未确认时在发送 prompt 前 fail-closed。示例与错误说明见[单次 ACP 模型派发](docs/interfaces.md#one-shot-acp-model-dispatch-task-and-dag)。
- **仅限已通告模型与管理范围：** 发现和选择仅覆盖各适配器在预检中当前实际通告的模型 ID，而不是供应商的全部模型。ACP 模型管理不会把模型注册进 OmO 的启动/原生模型注册表，也不会修改主会话的默认模型。
- **预检与确认后实跑：** 列出后端、发现模型和默认健康检查不会发送模型请求。只有显式确认验证（RPC/CLI 同时传 `verify: true` 与 `confirm: true`，或在 TUI 中确认）才会发送一次模型请求，可能产生费用。
- **需要重启生效：** 保存到 manifest 的修改（`set`、`enable`、`disable` 及 ACP 绑定）只在下一个新启动的 staged OmO 运行时生效（需重启 OmO）。

CLI/RPC 示例和完整字段说明见 [`/acp-model` 接口文档](docs/interfaces.md#acp-model)。后端配置示例在 [ACP 适配器指南](extensions/external-subagents/ACP-README.md)，各后端能做什么见[兼容矩阵](extensions/external-subagents/ACP-CAPABILITIES.md)，实现细节可以读 [Native 运行器接口](extensions/external-subagents/NATIVE-CONTRACT.md)。

内置 Qoder CLI、Qoder CLI CN 和 CodeBuddy Code 的预设。支持 ACP 的是终端版 CodeBuddy Code，不是 WorkBuddy 桌面客户端。这些 ACP v1 后端使用各自的登录态，且不公告系统提示通道。直接使用外部角色时不要配置 `prompt`；显式绑定的角色可以用带标签的首轮用户消息传递角色指令，但不具有系统优先级。配置见 [§4e](extensions/external-subagents/ACP-README.md#4e-ready-presets-for-qoder-cli-and-workbuddy--codebuddy-code)。

<a id="interfaces"></a>
## TUI、RPC 和 CLI

既可以在 TUI 用斜杠菜单，也可以通过原生 RPC 或 CLI 调用同一套操作。从已安装依赖的 checkout 运行：

```sh
node bin/omo-ext.js mode
node bin/omo-ext.js auto-compact --data '{"action":"preview","percent":45}'
node bin/omo-ext.js subagent-model --data '{"kind":"external"}' --json
node bin/omo-ext.js acp-model --data '{"action":"list"}'
node bin/omo-ext.js acp-model --data '{"action":"models"}' --json
```

[接口参考](docs/interfaces.md)列出了命令、请求和回执示例，以及 ACP 模型管理的启用条件。CLI 默认输出可读文本，加 `--json` 输出结构化结果。

<a id="tests"></a>
## 开发与测试

```sh
bun install
bun run test
```

测试使用本地夹具，不调用模型。要跑 overlay 集成测试，将 `OMO_EXTERNAL_SUBAGENTS_TEST_SOURCE` 设为已安装的 `omo-ai` **5.1.164** 包的绝对路径。要在隔离配置、不使用凭据的情况下验证原版 Native，运行 `bash scripts/native-smoke.sh /absolute/path/to/omo`。验证旧版时，给脚本追加第二个参数 `5.1.108`。

历史验证：早期 TUI 扩展在 Native **5.1.81**／Senpi **2026.11.19-5** 上测试；`/prompts` 在 Native **5.1.99** 上验证。
