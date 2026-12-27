# Codex 实况面板 (`codex-monitor`)

Antigravity 右边栏原生 Sidecar 可视化面板（与内置 Swarm 面板相同架构），用于实时围观 `codex-delegate` 的每一次 Codex CLI 执行过程：

- **执行过程**：逐条实时展示 Codex 的进展说明、执行的 Shell 命令（含退出码与可展开输出）、文件改动、联网检索与 MCP 工具调用。
- **最终报告**：内置 Markdown 渲染查看 `report.md` 及发送给 Codex 的 `prompt.md`。
- **会话列表**：查看当前对话与全部目录绑定的 Codex `thread_id`、轮数、缓存命中率，并可一键复制 `codex resume <UUID>` 或 Desktop Deep Link。

- **委派默认**：切换后续委派的模型和推理档位，两项都可单独跟随 Codex 全局配置。任务摘要和会话列表显示各自使用的模型与档位。
- **账号与额度**：显示默认 Provider、模型、推理强度及本地今日全部委派统计。官方账号优先使用 app-server，默认缓存 60 秒。最近会话快照仅代表该次路由，过期窗口不显示。
- **健康提醒**：琥珀标签提示闲置或上下文膨胀，仅建议交接，不切换线程。
- **终止**：在摘要或会话卡片上 3 秒内点击两次，经 CLI 核对运行身份后终止。已执行的操作不会回滚。

通过 Sidecar SDK 和本机 CLI 工作，不注册 MCP 工具。
