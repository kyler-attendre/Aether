import Cocoa
import WebKit

// MARK: - Data Models

struct QuotaWindowData: Decodable {
    let remainingPercent: Double
    let resetAtMs: Double?
}

extension QuotaWindowData {
    /// 重置时间已过时旧百分比失效，等新读数。
    var currentPercent: Double? {
        if let resetAtMs, resetAtMs > 0, resetAtMs <= Date().timeIntervalSince1970 * 1000 { return nil }
        return remainingPercent
    }
}

struct QuotaSnapshotData: Decodable {
    let primary: QuotaWindowData?
    let secondary: QuotaWindowData?
}

struct AccountSummaryData: Decodable {
    let email: String
    let stale: Bool?
    let quota: QuotaSnapshotData?
}

struct DaemonStateData: Decodable {
    let active: AccountSummaryData?
}

// MARK: - Aether Color (0% 红 4° → 50% 琥珀 42° → 100% 绿 146°，与 Web 面板一致)

func hslColor(h: Double, s: Double, l: Double, alpha: CGFloat = 1) -> NSColor {
    // HSL -> HSB
    let v = l + s * min(l, 1 - l)
    let sb = v == 0 ? 0 : 2 * (1 - l / v)
    return NSColor(calibratedHue: CGFloat(h / 360), saturation: CGFloat(sb), brightness: CGFloat(v), alpha: alpha)
}

func quotaRingColor(percent: Double?, isDark: Bool = false) -> NSColor {
    guard let raw = percent else {
        return NSColor.secondaryLabelColor.withAlphaComponent(0.35)
    }
    let p = max(0.0, min(100.0, raw))
    let hue = p <= 50 ? 4 + (p / 50) * 38 : 42 + ((p - 50) / 50) * 104
    let c = p / 100
    let sat = c <= 0.5 ? 0.76 : 0.76 - ((c - 0.5) / 0.5) * 0.14
    let light = (c <= 0.5 ? 0.49 : 0.49 - ((c - 0.5) / 0.5) * 0.08) + (isDark ? 0.10 : 0)
    return hslColor(h: hue, s: sat, l: light)
}

struct AetherInk {
    let isDark: Bool
    var surface: NSColor { isDark ? NSColor(srgbRed: 0.145, green: 0.145, blue: 0.137, alpha: 0.94) : NSColor(white: 1.0, alpha: 0.94) }
    var surfaceHover: NSColor { isDark ? NSColor(srgbRed: 0.18, green: 0.18, blue: 0.17, alpha: 0.96) : NSColor(srgbRed: 0.965, green: 0.96, blue: 0.95, alpha: 0.97) }
    var line: NSColor { isDark ? NSColor.white.withAlphaComponent(0.10) : NSColor(srgbRed: 0.12, green: 0.12, blue: 0.11, alpha: 0.10) }
    var lineHover: NSColor { isDark ? NSColor.white.withAlphaComponent(0.20) : NSColor(srgbRed: 0.12, green: 0.12, blue: 0.11, alpha: 0.18) }
    var track: NSColor { isDark ? NSColor.white.withAlphaComponent(0.12) : NSColor(srgbRed: 0.12, green: 0.12, blue: 0.11, alpha: 0.09) }
    var ink: NSColor { isDark ? NSColor(srgbRed: 0.93, green: 0.92, blue: 0.90, alpha: 1) : NSColor(srgbRed: 0.12, green: 0.12, blue: 0.11, alpha: 1) }
    var ink3: NSColor { isDark ? NSColor(srgbRed: 0.46, green: 0.45, blue: 0.42, alpha: 1) : NSColor(srgbRed: 0.59, green: 0.58, blue: 0.54, alpha: 1) }
}

// MARK: - Docked Pill View

final class QuotaPillView: NSView {
    var primaryPct: Double? = nil
    var secondaryPct: Double? = nil
    var isStale: Bool = false
    var isHovered: Bool = false

    var onClick: (() -> Void)?
    var onDragDeltaX: ((CGFloat) -> Void)?
    var onRightClick: ((NSEvent) -> Void)?

    private var mouseDownScreenPoint: NSPoint?
    private var didDrag: Bool = false
    private var trackingAreaRef: NSTrackingArea?

    override var isFlipped: Bool { true }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let ta = trackingAreaRef { removeTrackingArea(ta) }
        let ta = NSTrackingArea(
            rect: bounds,
            options: [.mouseEnteredAndExited, .activeAlways, .inVisibleRect],
            owner: self,
            userInfo: nil
        )
        addTrackingArea(ta)
        trackingAreaRef = ta
    }

    override func mouseEntered(with event: NSEvent) {
        isHovered = true
        needsDisplay = true
    }

    override func mouseExited(with event: NSEvent) {
        isHovered = false
        needsDisplay = true
    }

    override func mouseDown(with event: NSEvent) {
        mouseDownScreenPoint = NSEvent.mouseLocation
        didDrag = false
    }

    override func mouseDragged(with event: NSEvent) {
        guard let start = mouseDownScreenPoint else { return }
        let now = NSEvent.mouseLocation
        let dx = now.x - start.x
        if !didDrag && abs(dx) > 4.0 {
            didDrag = true
        }
        if didDrag {
            mouseDownScreenPoint = now
            onDragDeltaX?(dx)
        }
    }

    override func mouseUp(with event: NSEvent) {
        if !didDrag {
            onClick?()
        }
        mouseDownScreenPoint = nil
        didDrag = false
    }

    override func rightMouseDown(with event: NSEvent) {
        onRightClick?(event)
    }

    static let height: CGFloat = 26
    private static let numFont = NSFont.monospacedDigitSystemFont(ofSize: 11.5, weight: .semibold)
    private static let lblFont = NSFont.systemFont(ofSize: 10.5, weight: .medium)

    private static func segmentWidth(label: String, value: String) -> CGFloat {
        let lw = (label as NSString).size(withAttributes: [.font: lblFont]).width
        let vw = (value as NSString).size(withAttributes: [.font: numFont]).width
        return 13 + 6 + lw + 4 + vw   // ring + gap + label + gap + value
    }

    static func valueText(_ pct: Double?) -> String {
        pct.map { "\(Int(round($0)))%" } ?? "—"
    }

    /// 根据文字实际宽度算胶囊宽度，100% / 9% 都不会挤或空。
    func preferredWidth() -> CGFloat {
        let a = QuotaPillView.segmentWidth(label: "5h", value: QuotaPillView.valueText(primaryPct))
        let b = QuotaPillView.segmentWidth(label: "7d", value: QuotaPillView.valueText(secondaryPct))
        return ceil(11 + a + 19 + b + 12)
    }

    private func drawRing(center: CGPoint, radius: CGFloat, lineWidth: CGFloat, pct: Double?, ink: AetherInk) {
        guard let ctx = NSGraphicsContext.current?.cgContext else { return }
        ctx.saveGState()
        ctx.setLineWidth(lineWidth)
        ctx.setStrokeColor(ink.track.cgColor)
        ctx.addArc(center: center, radius: radius, startAngle: 0, endAngle: 2 * .pi, clockwise: false)
        ctx.strokePath()

        if let p = pct, p > 0.1 {
            let clamped = min(100.0, p)
            let start = -CGFloat.pi / 2
            let end = start + CGFloat(clamped / 100.0) * 2 * .pi
            ctx.setLineCap(.round)
            ctx.setStrokeColor((isStale ? ink.ink3 : quotaRingColor(percent: clamped, isDark: ink.isDark)).cgColor)
            ctx.addArc(center: center, radius: radius, startAngle: start, endAngle: end, clockwise: false)
            ctx.strokePath()
        }
        ctx.restoreGState()
    }

    private func drawSegment(x: CGFloat, cy: CGFloat, label: String, pct: Double?, ink: AetherInk) -> CGFloat {
        var cx = x
        drawRing(center: CGPoint(x: cx + 6.5, y: cy), radius: 5.5, lineWidth: 2.2, pct: pct, ink: ink)
        cx += 13 + 6
        let lAttr: [NSAttributedString.Key: Any] = [.font: QuotaPillView.lblFont, .foregroundColor: ink.ink3]
        let vAttr: [NSAttributedString.Key: Any] = [.font: QuotaPillView.numFont, .foregroundColor: isStale ? ink.ink3 : ink.ink]
        let lSize = (label as NSString).size(withAttributes: lAttr)
        (label as NSString).draw(at: NSPoint(x: cx, y: cy - lSize.height / 2 + 0.5), withAttributes: lAttr)
        cx += lSize.width + 4
        let value = QuotaPillView.valueText(pct)
        let vSize = (value as NSString).size(withAttributes: vAttr)
        (value as NSString).draw(at: NSPoint(x: cx, y: cy - vSize.height / 2), withAttributes: vAttr)
        return cx + vSize.width
    }

    override func draw(_ dirtyRect: NSRect) {
        super.draw(dirtyRect)
        let ink = AetherInk(isDark: effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua)
        let rect = bounds.insetBy(dx: 0.5, dy: 0.5)
        let path = NSBezierPath(roundedRect: rect, xRadius: rect.height / 2, yRadius: rect.height / 2)
        (isHovered ? ink.surfaceHover : ink.surface).setFill()
        path.fill()
        (isHovered ? ink.lineHover : ink.line).setStroke()
        path.lineWidth = 1
        path.stroke()

        let cy = bounds.height / 2
        let endA = drawSegment(x: 11, cy: cy, label: "5h", pct: primaryPct, ink: ink)
        ink.ink3.setFill()
        NSBezierPath(ovalIn: NSRect(x: endA + 8, y: cy - 1.5, width: 3, height: 3)).fill()
        _ = drawSegment(x: endA + 19, cy: cy, label: "7d", pct: secondaryPct, ink: ink)
    }
}

// MARK: - Non-Activating Floating Panel

final class FloatingHUDPanel: NSPanel {
    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }
}

final class PopoverPanel: NSPanel {
    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { false }
}

// MARK: - App Delegate

final class AppDelegate: NSObject, NSApplicationDelegate, WKScriptMessageHandler, WKNavigationDelegate {
    private let antigravityBundleId = "com.google.antigravity"
    private let daemonBaseURL = "http://127.0.0.1:58326"
    private let rightInsetKey = "AntigravityAetherRightInset"

    private var statusItem: NSStatusItem!
    private var pillPanel: FloatingHUDPanel!
    private var pillView: QuotaPillView!
    private var popoverPanel: PopoverPanel!
    private var webView: WKWebView!

    private var trackTimer: Timer?
    private var stateTimer: Timer?
    private var globalClickMonitor: Any?
    private var localKeyMonitor: Any?

    private var lastAntigravityWindowFrame: NSRect?
    private var rightInset: CGFloat = 230
    private var desiredPanelHeight: CGFloat = 560
    private var popoverAnchorMode: String = "pill" // "pill" or "menubar"

    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.setActivationPolicy(.accessory)
        if UserDefaults.standard.object(forKey: rightInsetKey) != nil {
            rightInset = CGFloat(UserDefaults.standard.double(forKey: rightInsetKey))
        }

        setupStatusItem()
        setupPillPanel()
        setupPopoverPanel()
        setupObservers()

        fetchDaemonState()
        updatePillPosition()

        // 服务刚启动时首次同步尚未完成，稍后再取一次
        DispatchQueue.main.asyncAfter(deadline: .now() + 4) { [weak self] in self?.fetchDaemonState() }

        stateTimer = Timer.scheduledTimer(withTimeInterval: 15.0, repeats: true) { [weak self] _ in
            self?.fetchDaemonState()
        }
        trackTimer = Timer.scheduledTimer(withTimeInterval: 0.16, repeats: true) { [weak self] _ in
            guard let self else { return }
            self.updatePillPosition()
            // 到点立即作废旧百分比，不等下一次轮询
            if let nextReset = self.nextReset, nextReset <= Date(), let state = self.shownState { self.applyState(state) }
        }
    }

    // MARK: - Status Item (Menu Bar)

    private func setupStatusItem() {
        statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        if let btn = statusItem.button {
            btn.attributedTitle = menuBarTitle(p: nil, s: nil)
            btn.font = NSFont.monospacedDigitSystemFont(ofSize: 12, weight: .medium)
            btn.target = self
            btn.action = #selector(statusItemClicked(_:))
            btn.sendAction(on: [.leftMouseUp, .rightMouseUp])
        }
    }

    /// 菜单栏：一个按最低余量着色的小圆点 + 「79 · 87」，安静、不抢眼。
    private func menuBarTitle(p: Double?, s: Double?, stale: Bool = false) -> NSAttributedString {
        let font = NSFont.monospacedDigitSystemFont(ofSize: 12, weight: .medium)
        let lowest = stale ? nil : [p, s].compactMap { $0 }.min()
        let dotColor = lowest == nil ? NSColor.tertiaryLabelColor : quotaRingColor(percent: lowest, isDark: NSApp.effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua)
        let out = NSMutableAttributedString()
        out.append(NSAttributedString(string: "●", attributes: [
            .font: NSFont.systemFont(ofSize: 8.5, weight: .regular),
            .foregroundColor: dotColor,
            .baselineOffset: 1.5,
        ]))
        let num: (Double?) -> String = { $0.map { "\(Int(round($0)))" } ?? "—" }
        let text = " \(num(p)) · \(num(s))"
        out.append(NSAttributedString(string: text, attributes: [
            .font: font,
            .foregroundColor: stale ? NSColor.tertiaryLabelColor : NSColor.labelColor,
        ]))
        return out
    }

    @objc private func statusItemClicked(_ sender: NSStatusBarButton) {
        if let event = NSApp.currentEvent, event.type == .rightMouseUp {
            showContextMenu(relativeTo: sender)
            return
        }
        popoverAnchorMode = "menubar"
        togglePopover()
    }

    // MARK: - Docked Pill Panel

    private func setupPillPanel() {
        let size = NSSize(width: 150, height: QuotaPillView.height)
        pillPanel = FloatingHUDPanel(
            contentRect: NSRect(origin: .zero, size: size),
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        pillPanel.isOpaque = false
        pillPanel.backgroundColor = .clear
        pillPanel.hasShadow = true
        pillPanel.level = .floating
        pillPanel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .ignoresCycle]
        pillPanel.isMovable = false
        pillPanel.hidesOnDeactivate = false

        pillView = QuotaPillView(frame: NSRect(origin: .zero, size: size))
        pillView.autoresizingMask = [.width, .height]
        pillView.onClick = { [weak self] in
            guard let self = self else { return }
            self.popoverAnchorMode = "pill"
            self.togglePopover()
        }
        pillView.onDragDeltaX = { [weak self] dx in
            guard let self = self, let antigravityFrame = self.lastAntigravityWindowFrame else { return }
            let nextInset = self.rightInset - dx
            let minInset: CGFloat = 14
            let maxInset = max(minInset, antigravityFrame.width - self.pillPanel.frame.width - 96)
            self.rightInset = max(minInset, min(maxInset, nextInset))
            UserDefaults.standard.set(Double(self.rightInset), forKey: self.rightInsetKey)
            self.applyPillFrame(antigravityFrame: antigravityFrame)
            if self.popoverPanel.isVisible && self.popoverAnchorMode == "pill" {
                self.positionPopover()
            }
        }
        pillView.onRightClick = { [weak self] _ in
            guard let self = self else { return }
            self.showContextMenu(relativeTo: self.pillView)
        }

        pillPanel.contentView = pillView
    }

    // MARK: - Popover WebView Panel

    private func setupPopoverPanel() {
        let width: CGFloat = 680
        let height: CGFloat = desiredPanelHeight

        popoverPanel = PopoverPanel(
            contentRect: NSRect(x: 0, y: 0, width: width, height: height),
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        popoverPanel.isOpaque = false
        popoverPanel.backgroundColor = .clear
        popoverPanel.hasShadow = true
        popoverPanel.level = .popUpMenu
        popoverPanel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .transient]

        let container = NSView(frame: NSRect(x: 0, y: 0, width: width, height: height))
        container.wantsLayer = true
        container.layer?.cornerRadius = 14
        container.layer?.cornerCurve = .continuous
        container.layer?.masksToBounds = true
        container.layer?.borderWidth = 0.5
        container.layer?.borderColor = NSColor.separatorColor.cgColor
        container.autoresizingMask = [.width, .height]

        let ucc = WKUserContentController()
        ucc.add(self, name: "resizePanel")
        ucc.add(self, name: "closePanel")

        let cfg = WKWebViewConfiguration()
        cfg.userContentController = ucc

        webView = WKWebView(frame: container.bounds, configuration: cfg)
        webView.autoresizingMask = [.width, .height]
        webView.navigationDelegate = self
        webView.setValue(false, forKey: "drawsBackground")

        container.addSubview(webView)
        popoverPanel.contentView = container

        if let url = URL(string: daemonBaseURL) {
            webView.load(URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData))
        }
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        let origin = message.frameInfo.securityOrigin
        guard message.frameInfo.isMainFrame, origin.protocol == "http",
              origin.host == "127.0.0.1", origin.port == 58326 else { return }
        if message.name == "closePanel" {
            hidePopover()
        } else if message.name == "resizePanel", let h = message.body as? NSNumber {
            let maxH = (NSScreen.main?.visibleFrame.height ?? 900) - 44
            let targetH = max(320, min(maxH, CGFloat(truncating: h)))
            if abs(targetH - desiredPanelHeight) > 2 {
                desiredPanelHeight = targetH
                if popoverPanel.isVisible {
                    positionPopover()
                }
            }
        }
    }

    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = navigationAction.request.url, url.scheme == "http",
              url.host == "127.0.0.1", url.port == 58326 else {
            decisionHandler(.cancel)
            return
        }
        decisionHandler(.allow)
    }

    // MARK: - Observers

    private func setupObservers() {
        let nc = NSWorkspace.shared.notificationCenter
        nc.addObserver(self, selector: #selector(workspaceDidChange(_:)), name: NSWorkspace.didActivateApplicationNotification, object: nil)
        nc.addObserver(self, selector: #selector(workspaceDidChange(_:)), name: NSWorkspace.didHideApplicationNotification, object: nil)
        nc.addObserver(self, selector: #selector(workspaceDidChange(_:)), name: NSWorkspace.didTerminateApplicationNotification, object: nil)

        globalClickMonitor = NSEvent.addGlobalMonitorForEvents(matching: [.leftMouseDown, .rightMouseDown]) { [weak self] _ in
            guard let self = self, self.popoverPanel.isVisible else { return }
            let loc = NSEvent.mouseLocation
            if !self.popoverPanel.frame.contains(loc) && !self.pillPanel.frame.contains(loc) {
                self.hidePopover()
            }
        }

        localKeyMonitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] event in
            if event.keyCode == 53, let self = self, self.popoverPanel.isVisible {
                self.hidePopover()
                return nil
            }
            return event
        }
    }

    @objc private func workspaceDidChange(_ notification: Notification) {
        updatePillPosition()
        // 切号会重启客户端，立刻重新读取，避免仍显示上一个账号的额度
        let app = notification.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication
        if app?.bundleIdentifier == antigravityBundleId { fetchDaemonState() }
    }

    // MARK: - Window Tracking

    private func primaryScreenHeight() -> CGFloat {
        if let zeroScreen = NSScreen.screens.first(where: { $0.frame.origin == .zero }) {
            return zeroScreen.frame.height
        }
        return NSScreen.screens.first?.frame.height ?? 900
    }

    private func findAntigravityFrontWindowFrame() -> NSRect? {
        guard let antigravityApp = NSRunningApplication.runningApplications(withBundleIdentifier: antigravityBundleId).first,
              !antigravityApp.isHidden else {
            return nil
        }
        let targetPid = antigravityApp.processIdentifier
        let opts: CGWindowListOption = [.optionOnScreenOnly, .excludeDesktopElements]
        guard let list = CGWindowListCopyWindowInfo(opts, kCGNullWindowID) as? [[String: Any]] else {
            return nil
        }
        let pHeight = primaryScreenHeight()
        for info in list {
            guard let pid = info[kCGWindowOwnerPID as String] as? pid_t, pid == targetPid else { continue }
            guard let layer = info[kCGWindowLayer as String] as? Int, layer == 0 else { continue }
            guard let boundsDict = info[kCGWindowBounds as String] as? [String: Any],
                  let x = boundsDict["X"] as? CGFloat,
                  let y = boundsDict["Y"] as? CGFloat,
                  let w = boundsDict["Width"] as? CGFloat,
                  let h = boundsDict["Height"] as? CGFloat,
                  w >= 400, h >= 260 else { continue }
            // Convert Quartz global coordinates (top-left origin on primary screen) to Cocoa (bottom-left origin)
            let cocoaY = pHeight - y - h
            return NSRect(x: x, y: cocoaY, width: w, height: h)
        }
        return nil
    }

    private func applyPillFrame(antigravityFrame: NSRect) {
        let width = pillView.preferredWidth()
        let height = QuotaPillView.height
        let minX = antigravityFrame.minX + 92
        let maxX = antigravityFrame.maxX - width - 14
        let rawX = antigravityFrame.maxX - width - rightInset
        let x = max(minX, min(maxX, rawX))
        let y = antigravityFrame.maxY - height - 8
        let newFrame = NSRect(x: round(x), y: round(y), width: width, height: height)
        if pillPanel.frame != newFrame {
            pillPanel.setFrame(newFrame, display: true)
        }
    }

    private func updatePillPosition() {
        let frontBundle = NSWorkspace.shared.frontmostApplication?.bundleIdentifier ?? ""
        let selfBundle = Bundle.main.bundleIdentifier ?? ""
        let isAntigravityFront = (frontBundle == antigravityBundleId)
        let isSelfFront = (frontBundle == selfBundle)

        if !isAntigravityFront && !(isSelfFront && popoverPanel.isVisible && popoverAnchorMode == "pill") {
            if pillPanel.isVisible {
                pillPanel.orderOut(nil)
            }
            if popoverPanel.isVisible && !isSelfFront {
                hidePopover()
            }
            return
        }

        guard let antigravityFrame = findAntigravityFrontWindowFrame() else {
            if pillPanel.isVisible { pillPanel.orderOut(nil) }
            return
        }

        lastAntigravityWindowFrame = antigravityFrame
        applyPillFrame(antigravityFrame: antigravityFrame)
        if !pillPanel.isVisible {
            pillPanel.orderFront(nil)
        }
    }

    // MARK: - Popover Presentation

    private func positionPopover() {
        var width: CGFloat = 680
        var height = desiredPanelHeight
        var origin = NSPoint(x: 100, y: 100)
        var screenFrame = NSScreen.main?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)

        if popoverAnchorMode == "pill", pillPanel.isVisible {
            let pFrame = pillPanel.frame
            if let s = NSScreen.screens.first(where: { $0.frame.intersects(pFrame) }) {
                screenFrame = s.visibleFrame
            }
            origin = NSPoint(x: pFrame.maxX, y: pFrame.minY - 8)
        } else if let btn = statusItem.button, let btnWin = btn.window {
            let bFrame = btnWin.frame
            if let s = NSScreen.screens.first(where: { $0.frame.intersects(bFrame) }) {
                screenFrame = s.visibleFrame
            }
            origin = NSPoint(x: bFrame.maxX, y: bFrame.minY - 6)
        }

        width = min(width, screenFrame.width - 20)
        height = min(height, screenFrame.height - 20)
        origin.x -= width
        origin.y -= height

        // Clamp within screen visible bounds
        origin.x = max(screenFrame.minX + 10, min(screenFrame.maxX - width - 10, origin.x))
        origin.y = max(screenFrame.minY + 10, min(screenFrame.maxY - height - 10, origin.y))

        popoverPanel.setFrame(NSRect(x: round(origin.x), y: round(origin.y), width: width, height: height), display: true)
    }

    private func togglePopover() {
        if popoverPanel.isVisible {
            hidePopover()
        } else {
            showPopover()
        }
    }

    private func showPopover() {
        if webView.url == nil, let url = URL(string: daemonBaseURL) {
            webView.load(URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData))
        } else {
            webView.evaluateJavaScript("window.__aetherReload && window.__aetherReload();", completionHandler: nil)
        }
        positionPopover()
        popoverPanel.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
    }

    private func hidePopover() {
        popoverPanel.orderOut(nil)
        fetchDaemonState()
    }

    // MARK: - Context Menu

    private func showContextMenu(relativeTo view: NSView) {
        let menu = NSMenu()
        menu.addItem(withTitle: "打开额度与账号面板", action: #selector(menuOpenPanel), keyEquivalent: "")
        menu.addItem(withTitle: "刷新全部账号额度", action: #selector(menuRefreshAll), keyEquivalent: "r")
        menu.addItem(withTitle: "重置顶栏悬浮位置", action: #selector(menuResetPosition), keyEquivalent: "")
        menu.addItem(.separator())
        menu.addItem(withTitle: "退出 Antigravity Aether", action: #selector(menuQuit), keyEquivalent: "q")
        menu.items.forEach { $0.target = self }
        NSMenu.popUpContextMenu(menu, with: NSApp.currentEvent ?? NSEvent(), for: view)
    }

    @objc private func menuOpenPanel() {
        showPopover()
    }

    @objc private func menuRefreshAll() {
        guard let url = URL(string: "\(daemonBaseURL)/api/refresh") else { return }
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue("1", forHTTPHeaderField: "X-Aether") // 守护进程要求写操作带此头（防跨站伪造）
        req.httpBody = "{}".data(using: .utf8)
        URLSession.shared.dataTask(with: req) { [weak self] _, _, _ in
            self?.fetchDaemonState()
        }.resume()
    }

    @objc private func menuResetPosition() {
        rightInset = 230
        UserDefaults.standard.set(Double(rightInset), forKey: rightInsetKey)
        updatePillPosition()
    }

    @objc private func menuQuit() {
        // 登录项会自动拉起退出的进程，先卸载本次登录的任务才能真正退出；下次登录仍会启动
        let task = Process()
        task.executableURL = URL(fileURLWithPath: "/bin/launchctl")
        task.arguments = ["bootout", "gui/\(getuid())/com.attendre.antigravity-aether-hud"]
        try? task.run()
        DispatchQueue.main.asyncAfter(deadline: .now() + 2) { NSApp.terminate(nil) }
    }

    // MARK: - Daemon State Polling

    private var consecutiveFailures = 0

    private func showDaemonUnavailable() {
        consecutiveFailures += 1
        guard consecutiveFailures >= 2 else { return } // 偶发一次失败不闪烁
        nextReset = nil
        pillView.primaryPct = nil
        pillView.secondaryPct = nil
        pillView.needsDisplay = true
        statusItem.button?.attributedTitle = menuBarTitle(p: nil, s: nil)
        statusItem.button?.toolTip = "Antigravity Aether 守护进程未响应"
        if let frame = lastAntigravityWindowFrame, pillPanel.isVisible {
            applyPillFrame(antigravityFrame: frame)
        }
    }

    private func fetchDaemonState() {
        guard let url = URL(string: "\(daemonBaseURL)/api/state") else { return }
        var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 8)
        req.httpMethod = "GET"
        URLSession.shared.dataTask(with: req) { [weak self] data, response, _ in
            guard let self = self else { return }
            let okStatus = (response as? HTTPURLResponse).map { (200..<300).contains($0.statusCode) } ?? false
            guard okStatus, let data = data, let parsed = try? JSONDecoder().decode(DaemonStateData.self, from: data) else {
                // 守护进程没响应时不要继续显示旧数字，否则看起来像额度一直没变
                DispatchQueue.main.async { self.showDaemonUnavailable() }
                return
            }
            DispatchQueue.main.async {
                self.consecutiveFailures = 0
                self.applyState(parsed)
            }
        }.resume()
    }

    private var shownState: DaemonStateData?
    private var nextReset: Date?

    private func applyState(_ parsed: DaemonStateData) {
        shownState = parsed
        nextReset = [parsed.active?.quota?.primary, parsed.active?.quota?.secondary]
            .compactMap { $0?.resetAtMs.map { Date(timeIntervalSince1970: $0 / 1000) } }
            .filter { $0 > Date() }.min()
        // 没能更新的数字变灰，不当成当前额度显示
        let stale = parsed.active?.stale ?? false
        let quota = parsed.active?.quota
        let p = quota?.primary?.currentPercent
        let s = quota?.secondary?.currentPercent
        self.pillView.primaryPct = p
        self.pillView.secondaryPct = s
        self.pillView.isStale = stale
        self.pillView.needsDisplay = true

        if let antigravityFrame = self.lastAntigravityWindowFrame, self.pillPanel.isVisible {
            self.applyPillFrame(antigravityFrame: antigravityFrame)
        }

        let pText = QuotaPillView.valueText(p)
        let sText = QuotaPillView.valueText(s)
        let quotaText = "5h \(pText) / 7d \(sText)"
        self.statusItem.button?.attributedTitle = self.menuBarTitle(p: p, s: s, stale: stale)
        self.statusItem.button?.toolTip = parsed.active.map { "\($0.email) · \(stale ? "未能更新，上次 \(quotaText)" : quotaText)" } ?? "Antigravity Aether"
    }
}

// MARK: - Entry Point

let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.run()
