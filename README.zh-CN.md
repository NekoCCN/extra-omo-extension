# Extra OmO Extension

[English](README.md) | 简体中文

给 [OmO Native](https://omo.dev/) 装几个顺手的扩展：侧栏更紧凑，在终端里给子代理换模型，也能把外部 ACP agent 派进 OmO 的 Task 和 DAG。

## 安装

```sh
omo install git:github.com/NekoCCN/extra-omo-extension
```

重启 OmO，或在空闲会话里运行 `/reload`，就能加载 [`package.json`](package.json) 里的七个扩展。想用 ACP 的话，按下面的步骤单独配置。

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
| `agent-detail-style` | 点开 **AGENTS** 行，在固定大小的弹窗里滚动；长回复和工具组可以分别折叠。 |
| `sidebar-density` | 压缩工具和 TODO 行，显示最多八个 **AGENTS**；从 **BACKGROUND** 看后台命令和监控。 |
| `subagent-model` | 用 `/subagent-model` 修改原生路由，管理已显式启用的 ACP 角色绑定。 |
| `auto-compact` | 用 `/auto-compact` 看上下文占用，为每个模型设置何时开始压缩。 |
| `planning-guide` | 用 `/mode` 在当前会话切换 OmO、Standard 和 Bot；在 OmO 模式下注入规划指引。 |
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

需要检查适配器时再加载 `/acp-health`。只有显式传 `--verify` 才会向模型发提示：

```sh
OMO_EXTERNAL_SUBAGENTS_MANIFEST=/absolute/path/manifest.json /absolute/new/overlay/bin/omo.js \
  --extension /absolute/path/to/extra-omo-extension/extensions/external-subagents/health-command.js
```

后端配置示例在 [ACP 适配器指南](extensions/external-subagents/ACP-README.md)。各后端能做什么见[兼容矩阵](extensions/external-subagents/ACP-CAPABILITIES.md)，想看实现细节可以读 [Native 运行器接口](extensions/external-subagents/NATIVE-CONTRACT.md)。

内置 Qoder CLI、Qoder CLI CN 和 CodeBuddy Code 的预设。支持 ACP 的是终端版 CodeBuddy Code，不是 WorkBuddy 桌面客户端。这些 ACP v1 后端使用各自的登录态，且不公告系统提示通道。直接使用外部角色时不要配置 `prompt`；显式绑定的角色可以用带标签的首轮用户消息传递角色指令，但不具有系统优先级。配置见 [§4e](extensions/external-subagents/ACP-README.md#4e-ready-presets-for-qoder-cli-and-workbuddy--codebuddy-code)。

## TUI、RPC 和 CLI

既可以在 TUI 用斜杠菜单，也可以通过原生 RPC 或 CLI 调用同一套操作。从已安装依赖的 checkout 运行：

```sh
node bin/omo-ext.js mode
node bin/omo-ext.js auto-compact --data '{"action":"preview","percent":45}'
node bin/omo-ext.js subagent-model --data '{"kind":"external"}' --json
```

[接口参考](docs/interfaces.md)列出了命令、请求和回执示例，以及 ACP 模型管理的启用条件。CLI 默认输出可读文本，加 `--json` 输出结构化结果。

## 开发与测试

```sh
bun install
bun run test
```

测试使用本地夹具，不调用模型。要跑 Native 构建和 RPC 集成测试，先把 `OMO_EXTERNAL_SUBAGENTS_TEST_SOURCE` 设为已安装的 `omo-ai` **5.1.99** 包的绝对路径。
