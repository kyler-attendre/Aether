# Aether Lite 仓库开发与安全红线（AGENTS.md）

1. **严禁覆盖、清空或删除对话记录**：任何脚本不得删除、清空或覆盖 `~/.gemini/antigravity/conversations/`、`brain/`、`annotations/`、`conversation_summaries.db`、`~/.gemini/config/projects/`。升级前必须先执行只读备份到 `~/AntigravityBackups/`。
2. **严禁改写 `app.asar` 或执行 `codesign --force --deep --sign -`**：必须始终保持 `/Applications/Antigravity.app` 为 Google 官方原版签名（`TeamIdentifier=EQHXZ8M8AV`），所有扩展功能仅允许通过免改盘 `node cli.js watch`（CDP）挂载。
3. **功能范围锁定**：仅保留 **额度管理（Quota）**、**账号切换（Accounts，含自动重启）**、**安全官方自动更新（`aether/safe-update-mac.sh`）** 与 **一键「官方 / Claude」双风格切换（官方配色字体 vs 仿 Claude 配色与对话区排版，无 DIY）**，其余启动动画、DIY 颜色/字体设置、免 TUN 代理、宿主设置页劫持等全部禁止引入。
4. **严禁启动未隔离 `$HOME` 的多份实例**（禁止使用旧版 `dev-sandbox.sh` / `Antigravity-Dev.app`）。
