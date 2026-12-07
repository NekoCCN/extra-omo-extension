# Extra OmO Extension

[English](README.md) | 简体中文

给 [OmO Native](https://omo.dev/) 装几个顺手的扩展：侧栏更紧凑，在终端里给子代理换模型，也能把外部 ACP agent 派进 OmO 的 Task 和 DAG。

## 安装

```sh
omo install git:github.com/NekoCCN/extra-omo-extension
```

重启 OmO，或在空闲会话里运行 `/reload`，就能加载 [`package.json`](package.json) 里的八个扩展。想用 ACP 的话，按下面的步骤单独配置。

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

早期的 TUI 扩展在 OmO Native **5.1.81**、Senpi **2026.11.19-5** 上测试过；`/prompts` 在 OmO Native **5.1.99** 上验证。已经手动装过的扩展，保留一份就好。

## 扩展一览

| 扩展 | 能做什么 |
| --- | --- |
| `acp-model` | 通过首屏可搜索「模型列表」跨后端浏览 ACP 模型、提供只读发现工具 `acp_models`、设置直接角色默认模型、启停后端，以及执行预检或确认后实跑。 |
| `agent-detail-style` | 点开 **AGENTS** 行，在固定大小的弹窗里滚动；长回复和工具组可以分别折叠。 |
| `sidebar-density` | 压缩工具和 TODO 行，显示最多八个 **AGENTS**；从 **BACKGROUND** 看后台命令和监控。 |
| `subagent-model` | 用 `/subagent-model` 修改原生路由，管理各原生角色/分类的 ACP 绑定及已托管的外部角色默认模型。 |
| `auto-compact` | 用 `/auto-compact` 看上下文占用，为每个模型设置何时开始压缩。 |
| `planning-guide` | 用 `/mode` 即时切换 OmO、Standard 和 Bot，或查看[四种受限启动模式](docs/interfaces.md#restricted-session-modes)。 |
| `prompts` | 用 `/prompts` 管理自建提示词并设置注入时机。 |
| `herdr-status` | 在 Herdr 里用已安装的 `sakura-nocturne`，不改全局主题。 |

## 管理提示词

打开 `/prompts` 新增或编辑提示词。新条目默认关闭；开启后，可选「会话首轮和每次压缩后的第一个正常回合」或「每个正常回合」。关闭保留正文和注入时机，删除需要确认。

`/prompts` 和 `planning-guide` 可以独立加载。`/mode` 仍控制内置规划指引，不会改变你保存的提示词。机器调用见 [RPC 示例](docs/interfaces.md#prompt-library)。

## 把 ACP agent 当子代理派工

[Agent Client Protocol](https://agentclientprotocol.com/) 兼容层把外部 agent 接到 OmO 的任务管理器里。可以直接起一个 Task，也能把它放进 DAG。任务状态和结果由 OmO 管，子代理的对话归到发起任务的会话下。

ACP v1 会记录实际调用的工具和后端上报的成败。还没出结果的调用就显示没有结果。ACP v2 目前记录能归到本轮的文本。日志不写私有思考、原始工具参数或输出。测试中，未修改的 OmO Web **0.1.23** 直接读出了这份原生记录。

先照[桥接指南](extensions/external-subagents/README.md)准备受信任的适配器和 manifest。把仓库克隆到本地后，用已安装的 OmO Native **5.1.99** 构建独立的 overlay：

```sh
bun extensions/external-subagents/stage.js /absolute/path/to/omo-ai /absolute/new/overlay
OMO_EXTERNAL_SUBAGENTS_MANIFEST=/absolute/path/manifest.json /absolute/new/overlay/bin/omo.js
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

## 开发与测试

```sh
bun install
bun run test
```

测试使用本地夹具，不调用模型。要跑 Native 构建和 RPC 集成测试，先把 `OMO_EXTERNAL_SUBAGENTS_TEST_SOURCE` 设为已安装的 `omo-ai` **5.1.99** 包的绝对路径。
