# Antigravity Aether HUD

Antigravity Aether 由独立的 Node 服务、Web 面板和 Swift 悬浮窗组成。Node 仅监听 `127.0.0.1:58326`，Swift 用 AppKit 在 Antigravity 前台窗口旁显示额度胶囊，并用 WKWebView 打开同一地址的面板。离开 Antigravity 后仍可从菜单栏打开面板。

## 构建和启动

需要 macOS 13 或更新版本、Xcode Command Line Tools 和 Node.js 22 或更新版本。在仓库根目录运行：

```bash
./aether-hud/build-hud.sh
./aether-hud/start-aether-hud.sh
```

产物位于 `aether-hud/dist/AntigravityAetherHUD.app`。启动脚本等待自己的 Node 进程开始监听并确认 `/api/state` 可用，再启动 HUD。端口已被占用时退出。退出 HUD 会关闭由脚本启动的 Node 服务。

仅检查磁盘缓存和面板时，可运行 `node aether-hud/server.js --read-only`。服务会提供静态资源和 `GET /api/state`，并禁用写接口与后台轮询。

## 额度和切号

当前账号优先通过 Antigravity 官方本地语言服务读取 Gemini 主池的 5 小时和 7 天额度。其他账号由 Google 验证各自的凭据归属，再通过 Cloud Code 获取配额。Google 仅返回一个配额桶时，面板和胶囊将其显示为「配额」，面板也显示返回的重置时间。账号行可显示已授权的 Argon 或 Carbon 额度。

额度快照存于 `~/Library/Application Support/AntigravityContextMeter/accounts_v1.json`。刷新失败或缺少已有窗口时，账号标注同步错误并保留上次快照。凭据归属错配时，面板会提示重新授权，并隐藏归属未经确认的旧读数。后台约每 15 秒检测当前账号和评估规则。自动切号开启时每分钟尝试同步当前账号额度，其余账号约每 5 分钟尝试同步。

自动切号使用账号文件中的 `autoSwitch` 原有配置和规则引擎。旧额度池的规则可在面板选定 Gemini 窗口后保存。规则启用且开启空闲保护时，独立服务通过 Antigravity 自有语言服务核查正在生成的会话。编辑器中尚未提交的草稿不在语言服务状态里。切号沿用账号管理器的凭据写入和回滚机制，正常退出客户端后用 Launch Services 重新打开官方 App，然后用新客户端进程返回的账号确认结果。

旧面板通过 CDP 注入 Antigravity。独立 HUD 在自己的进程里定位宿主窗口和展示界面，并通过官方本地语言服务读取当前账号和生成状态。常规启动不附加参数或修改 Antigravity.app。旧启动器与 LaunchAgent 的停用由部署协调者处理。
