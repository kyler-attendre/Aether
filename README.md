# Aether

macOS 上的额度悬浮窗，分别用于 **Google Antigravity** 和 **OpenAI Codex**。两个版本用同一套设计语言，各自独立运行。

| 目录 | 用于 | 本地端口 |
| --- | --- | --- |
| [`antigravity-aether/`](antigravity-aether/) | Google Antigravity | 58326 |
| [`codex-aether/`](codex-aether/) | Codex 桌面版 | 58325 |

## 功能

- 5 小时和 7 天两个额度窗口：剩余百分比、重置时间，以及按当前用量能不能撑到重置
- 多账号管理，切换时自动重启对应的应用
- 自动切号：剩余额度低于设定值时，切到候选账号
- 跟随应用窗口的胶囊、菜单栏数字和弹出面板

## 工作方式

每个版本由一个只监听 `127.0.0.1` 的 Node 服务和一个 Swift 悬浮窗组成。悬浮窗不修改应用本体，也不需要调试端口。账号数据保存在本机，不在仓库里。

## 构建和启动

需要 macOS 13 以上、Node.js 和 Xcode 命令行工具。

Antigravity 版：

```bash
cd antigravity-aether/aether-hud
./build-hud.sh
./start-aether-hud.sh
```

Codex 版：

```bash
cd codex-aether
./build-hud.sh
./start-codex-aether.sh
```

> `antigravity-aether/` 里还保留着旧的注入方式（`aether/launch-aether-lite.sh`、`cli.js watch`）。它会让 Antigravity 带调试端口启动，导致内置浏览器白屏，不建议使用。

## 致谢

Antigravity 版借鉴并改造自 ELviS 的 [antigravity-context-viewer](https://github.com/elviscjn-cjn/antigravity-context-viewer)（MIT License）。其他借鉴来源见 [`antigravity-aether/README.md`](antigravity-aether/README.md) 和 [`THIRD_PARTY_NOTICES.md`](antigravity-aether/THIRD_PARTY_NOTICES.md)。

## 许可

[MIT](LICENSE)

本项目与 Google、OpenAI 没有关联。
