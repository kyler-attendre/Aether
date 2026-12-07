# Aether for Google Antigravity

Antigravity 的额度悬浮窗：查看 Gemini 的 5 小时 / 7 天额度，管理和切换账号，按规则自动切号。总览和构建方法见[仓库首页](../README.md)。

- 悬浮窗的服务、面板和 Swift 代码在 [`aether-hud/`](aether-hud/)
- 额度读取、账号管理等底层代码在本目录的 `meter-*.js`
- 开发约束见 [`AGENTS.md`](AGENTS.md)：不修改 `app.asar`，不改签名，不动对话数据
- 旧的注入方式（`aether/`、`cli.js watch`）仍保留，但会让内置浏览器白屏，不建议使用

---

## 致谢与借鉴 (Credits & Acknowledgments)

**Aether** 在底层架构、监控引擎与视觉设计上借鉴并融合了以下优秀开源项目的理念，特此致谢：

- 上下文与 Token 监控内核及纯 Node ASAR 引擎借鉴并改造自 **[`elviscjn-cjn/antigravity-context-viewer`](https://github.com/elviscjn-cjn/antigravity-context-viewer)**（MIT License）
- 全窗连续壁纸与自适应毛玻璃遮罩设计灵感源自 **[`Fei-Away/Codex-Dream-Skin`](https://github.com/Fei-Away/Codex-Dream-Skin)**（MIT License）
- Claude 风格明暗配色与组件 CSS 变量体系借鉴自 **[`AlexByoung/Claudized-Antigravity`](https://github.com/AlexByoung/Claudized-Antigravity)**（MIT License）
- 随包客户端简体中文词典基于 **[`antigravity-cn-community/Antigravity-Chinese-Localization`](https://github.com/antigravity-cn-community/Antigravity-Chinese-Localization)**（Release `v2.34.0`，MIT License），感谢 **aabbWei** 与 **antigravity-cn-community** 贡献者；完整许可见 [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md)
