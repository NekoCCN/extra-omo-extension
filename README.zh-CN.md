# Extra OmO Extension

[English](README.md) | 简体中文

面向 [OmO Native](https://omo.dev/) 的社区扩展和工具集合，非官方发行版。不附带个人配置、本机专用配置、模型供应商配置、API 凭据、厂商 CLI 或第三方插件。

仓库有两部分，安装方式和兼容版本不同：

1. **6 个默认扩展**：由 [`package.json`](package.json) 的 `pi.extensions` 声明，通过 `omo install` 安装。
2. **可选的外部子代理与 ACP 兼容层**：位于 `extensions/external-subagents/`，不随 `omo install` 启用，需要用指定版本的 OmO Native 单独构建 overlay。

## 兼容版本锁定

| 组件范围 | 兼容版本锁定 | 说明 |
| --- | --- | --- |
| 默认包扩展（6 个插件） | OmO Native **5.1.81**、Senpi **2026.11.19-5** | 原版文档记录的 TUI 扩展集。属于面向原生 TUI 界面的本地扩展；其他宿主环境或后续 OmO 版本可能存在差异。 |
| 可选外部子代理与 ACP 桥接（`extensions/external-subagents`） | 仅限 OmO Native **5.1.84** | 配套锁定版本由 `stage.js` 强制校验，在复制文件前会同时检查包版本 `5.1.84` 以及 `plugin/extensions/omo-task.js` 的精确 SHA-256 哈希。 |

## 默认扩展

### 安装

在 OmO Native 中从 GitHub 安装这 6 个默认扩展：

```sh
omo install git:github.com/NekoCCN/extra-omo-extension
```

安装完成后重启 OmO，或在空闲会话中运行 `/reload`。如果代理目录中已存在某个扩展的手动副本，请勿同时加载两份副本。

如需仅启用部分扩展，可在 `settings.json` 中使用带 `extensions` 列表的 OmO 包条目：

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

> 对本仓库而言，`omo install` 和 `/reload` 加载的是下列默认扩展，不会启用外部子代理桥接或 `/acp-health`。

### 包含的默认插件

| 扩展 | 功能说明 | 前置要求与限制 |
| --- | --- | --- |
| `agent-detail-style` | 重新排布从现有 **AGENTS** 行打开的弹窗。工具分组与长回复可独立折叠且不丢失文本；点击对应行或使用 `Tab` / `Enter` / `Ctrl+O` 切换。滚动时外框保持固定，原生被截断的记录会明确标注。 | 需在全屏 TUI 中使用原生可点击侧边栏。读取原生转录快照，而非实时工具输出流；遇到未知弹窗结构时会保留原生渲染。 |
| `auto-compact` | `/auto-compact` 展示模型上下文占用情况，并支持按模型预览、保存或重置提前压缩边界。 | 仅限 TUI。确认后会向 `settings.json` 写入预留空间覆盖项；本身不执行压缩，也不会修改其自适应策略。 |
| `herdr-status` | 当会话运行于 Herdr 内部时自动应用 `sakura-nocturne` 主题，且不会全局持久化该主题设置。 | 需使用 Herdr 且已预先安装同名主题；本仓库不附带该主题文件。 |
| `planning-guide` | 提醒主会话合理规划任务规模、在合适场景优先使用 `mass-ulw`，并在获得充分证据后及时收手。 | 基于现有 OmO 工作流运行；不会开启正式 Ultrawork，也不会向子会话注入提醒。 |
| `sidebar-density` | 紧凑显示工具与 TODO 列表，最多展示 8 个 **AGENTS**，并为当前会话的 Shell 后台任务与监控器新增可点击的 **BACKGROUND** 行。 | 需使用原生全屏侧边栏。后台弹窗为只读视图；本扩展本身不会自动开启侧边栏。 |
| `subagent-model` | `/subagent-model` 提供面向原生角色与分类的模型、思考强度（thinking）及描述编辑界面。 | 需使用 TUI、已有 OmO 配置以及 `omo doctor --models --json`。不附带任何预设提供商密钥或模型路由规则。 |

这些 TUI 适配器均为本地扩展，不会修改 OmO 安装器或运行时本身。

## 可选外部子代理与 ACP 桥接（实验性）

`extensions/external-subagents/` 提供一套便携式桥接层及可复用的 [Agent Client Protocol](https://agentclientprotocol.com/) 封装（`defineAcpAdapter`），用于将调用方自行提供的本地适配器模块（`adapterVersion` 1 单次执行模式或 2 常驻模式）或外部 ACP 服务，作为显式配置的 `external-*` 角色接入 OmO Native 的任务与 DAG 管理器运行。

### 如何接入原生任务系统

- **沿用原生 Task 和 DAG**：外部子代理由现有的任务管理器派工，任务归属和结果沿用原生机制。外部任务不能跨进程恢复；已提交的回合出错后不会自动重放。
- **写入原生子会话记录**：记录调用方提示、后续消息、受长度限制的公开助手文本，以及能确认归属的工具事件。**ACP wire v1** 只有收到真实终态才记录工具成功或失败；有安全的内容类型计数时一并记录。没收到终态的调用不标成功。**ACP wire v2** 当前只记录能确认归属的文本，不记录工具调用。
- **记录只用于查看**：不写入生成的指令、私有思考、远端 ID、工具参数或原始输出；可见文本中的可识别凭据和路径会脱敏。子会话记录不可用时，仍可读取原有 `task_output`。
- **默认拒绝权限，不捆绑凭据**：`defineAcpAdapter` 默认使用 `backend: "generic"` 和 `permissionPolicy: "deny"`。受信任的封装可显式选用 `"auto-approve"` 或 `"always-approve"`，仅限运行中的 ACP v1 回合。`stdio.js` 只继承少量系统与区域环境变量，调用方不显式传入就不会继承主目录或凭据变量。兼容层不会执行自己无法强制落实的原生 `tools`、`disallowed_tools` 或 `permission` 配置，而是在规划阶段拒绝。

验收时，未修改的 OmO Web **0.1.23** 直接读取同一份原生记录，显示了角色对话和工具结果；没有为 Web 另接接口。

### 独立构建（Staging）与启动路径

该桥接层**不会**通过 `omo install` 或 `/reload` 启用。请在本仓库的本地检出目录中，针对已安装的 **OmO Native 5.1.84** 包构建一个独立的 overlay 目录（不会修改原版安装），将 `OMO_EXTERNAL_SUBAGENTS_MANIFEST` 指向你的绝对路径清单文件，再启动构建好的可执行入口：

```sh
bun extensions/external-subagents/stage.js /absolute/path/to/omo-ai /absolute/new/overlay
OMO_EXTERNAL_SUBAGENTS_MANIFEST=/absolute/path/manifest.json /absolute/new/overlay/bin/omo.js
```

如需携带桥接重启，重新运行 `/absolute/new/overlay/bin/omo.js` 即可；如需回滚，直接运行原版 `omo` 可执行文件即可。

可选的 `/acp-health` 诊断命令同样需手动启用，默认不加载。启动时通过 `--extension` 显式传入（默认检查仅打开会话而不发送模型提示词；`--verify` 需显式指定才会触发）：

```sh
OMO_EXTERNAL_SUBAGENTS_MANIFEST=/absolute/path/manifest.json /absolute/new/overlay/bin/omo.js \
  --extension /absolute/path/to/extra-omo-extension/extensions/external-subagents/health-command.js
```

### 本地文档

- [外部子代理桥接指南](extensions/external-subagents/README.md) — `external-*` 角色与清单配置、v1/v2 适配器契约、边界限制、构建流程及已验证限制。
- [ACP 封装指南](extensions/external-subagents/ACP-README.md) — `defineAcpAdapter` API、后端配置示例、wire v1 与 v2 的行为差异、原生任务记录、`/acp-health` 与错误码。
- [ACP 兼容矩阵](extensions/external-subagents/ACP-CAPABILITIES.md) — 基于实测探测整理的各 ACP 后端能力矩阵。
- [Native 5.1.84 契约说明](extensions/external-subagents/NATIVE-CONTRACT.md) — 锁定版本 OmO Native 5.1.84 的运行器接口说明。

## 开发与测试

```sh
bun install
bun test ./extensions
```

默认测试套件完全基于确定性本地测试夹具（fixtures）运行，无需厂商二进制文件、凭据或实时模型请求。

如需同时运行针对 Native 5.1.84 的 staging 与 RPC 集成测试，请在运行测试前将 `OMO_EXTERNAL_SUBAGENTS_TEST_SOURCE` 设置为对应锁定版本 `omo-ai` 包的绝对路径。
