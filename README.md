# Antigravity 的 Codex 委派工具

Antigravity（AGY）调用本机的 OpenAI Codex CLI 排查问题、修改代码、运行测试和执行只读审查。AGY 负责明确任务、发起调用和验收结果。

同一对话中的后续任务可以自动续接原有 Codex 会话。另有两个可选插件，分别用于在右边栏查看执行过程和开启重型任务自动委派。

<img src="docs/images/codex-monitor.png" width="420" alt="实况面板示例（模拟数据）" />

*Codex 实况面板（模拟数据）*

## 组件

| 源码目录 | 职责 | 安装路径 |
| --- | --- | --- |
| [skills/codex-delegate](skills/codex-delegate/) | 核心技能与命令行脚本，负责委派、续接、分叉、审查和取消任务 | `~/.gemini/config/skills/codex-delegate/` |
| [plugins/codex-monitor](plugins/codex-monitor/) | 可选的右边栏实况面板，展示执行过程、报告、会话和额度 | `~/.gemini/config/plugins/codex-monitor/` |
| [plugins/codex-economy-mode](plugins/codex-economy-mode/) | 可选的省额度开关，让 AGY 优先把重型任务委派给 Codex | `~/.gemini/config/plugins/codex-economy-mode/` |

## 环境要求

- macOS 或 Linux，已安装 Antigravity IDE 和 `rsync`。
- AGY 的运行环境能找到 `codex` 命令，且 Codex CLI 已登录或配置好模型提供方（Provider）。
- Python 3。委派脚本只使用标准库。面板调用脚本时使用 `/usr/bin/python3`。
- 使用实况面板时需要 Node.js。面板后端由 AGY 内置的 `sidecar_sdk` 托管，无需单独启动服务。

## 安装与更新

**执行权限**：`run`、`new` 和 `fork` 默认使用 `danger-full-access`。如果只需讨论方案或排查问题，可以让 AGY 指定 `--sandbox read-only`。`review` 固定只读，默认在独立的 `review` 槽位运行。

在仓库根目录执行以下命令，首次安装全部三个组件。只需要手动委派时，可以从循环列表中去掉两个插件。

```sh
for component in skills/codex-delegate plugins/codex-monitor plugins/codex-economy-mode; do
  mkdir -p "$HOME/.gemini/config/$component" &&
  rsync -aic --exclude-from=.gitignore "$component/" "$HOME/.gemini/config/$component/"
done
```

在 AGY 的插件管理中按需启用「Codex 实况面板」和「Codex 省额度委派模式」。

修改仓库源码后，安装副本不会自动更新。将 `component` 设为上表中的源码目录，先预览差异。

```sh
component=plugins/codex-monitor
rsync -aicn --exclude-from=.gitignore "$component/" "$HOME/.gemini/config/$component/"
```

确认安装目录中的同名文件可以覆盖后，在同一终端执行同步。目标目录独有的文件会保留。

```sh
rsync -aic --exclude-from=.gitignore "$component/" "$HOME/.gemini/config/$component/"
```

## 在 AGY 中使用

| 场景 | 可以直接对 AGY 说 |
| --- | --- |
| 委派排查 | 让 Codex 先只读排查测试为什么失败，给出复现步骤。 |
| 续接任务 | 继续刚才的 Codex 会话，按确认的方案修复并跑回归。 |
| 比较方案 | 你先给出判断，再请 Codex 指出两个方案的风险。针对分歧继续追问，最后说明取舍依据。 |
| 独立审查 | 让 Codex 用 `review` 独立挑刺，只读审查当前改动，标明触发条件和影响范围。 |
| 查看进度 | 打开 Codex 实况面板，查看当前任务的命令输出和最终报告。 |

首次 `run` 会绑定 AGY 对话、槽位（默认 `main`）和工作目录。三者相同时，后续调用自动续接。换到新对话后，可以让 AGY 先列出当前目录的历史线程，再用 `attach` 接续。更多命令见 [技能说明](skills/codex-delegate/SKILL.md)。

用 `codex-delegate config show|set|clear` 或实况面板的「委派默认」查看和切换全局委派模型与推理档位。未设置的项跟随 Codex 全局配置。

启用实况面板后，点击 AGY 后台任务回复中的「Codex 实况」即可打开右边栏。AGY 内的入口为 `[Codex 实况](sidecar://codex-monitor/codex_board/)`。关闭省额度插件后，仍可点名让 Codex 执行任务。

## 运行数据与本地自检

会话绑定、任务提示词、执行日志和报告默认保存在 `~/.local/state/agy-codex/`。测试时可在独立终端执行 `export AGY_CODEX_STATE_DIR="$(mktemp -d)"`，将委派记录隔离到临时目录。联调面板时，让 AGY 进程也使用同一变量值。

在仓库根目录检查命令行入口和 Python、JavaScript 语法。这些命令不会发起 Codex 任务。

```sh
./skills/codex-delegate/scripts/codex-delegate --help
python3 -m py_compile skills/codex-delegate/scripts/codex-delegate
node --check plugins/codex-monitor/sidecars/codex_board/main.mjs && node --check plugins/codex-monitor/sidecars/codex_board/app.js
```
