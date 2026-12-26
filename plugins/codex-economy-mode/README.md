# Codex 省额度委派模式 (`codex-economy-mode`)

这是一个极薄的 Antigravity 开关插件，仅包含一条精简常驻规则（`rules/AGENTS.md`），用于在 AGY 额度紧张时自动提醒 AGY 将重型排查、命令执行和代码改动优先委派给本机 Codex CLI。

## 与本体 Skill 的关系

- **本体技能与脚本**位于 AGY 专属全局目录 `~/.gemini/config/skills/codex-delegate/`（仅 AGY 加载，Codex 不会误读，支持会话自动复用）。
- **关闭本插件**后：AGY 不再自动偏置委派（零常驻规则 token 消耗），但当你手动说「叫 Codex 排查 / 讨论 / 干活」时，仍可随时按需触发 `codex-delegate` 技能。
- **开启本插件**后，AGY 优先通过 `codex-delegate` 委派重型任务，遇到难题或方案取舍时会主动与 Codex 讨论，必要时进行多轮对辩，验收时根据实际触发条件和影响范围复核严重度，避免过度防御。
