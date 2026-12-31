import CFNetwork
import Foundation
import Network
import PngFence
import Security
import Tauri
import UIKit
import WebKit

private struct ChromeState: Decodable {
    let surfaceHex: String
    let isDarkIcons: Bool
    let hideStatusBar: Bool
    let reconcile: Bool
    let revision: Int64
}
private struct VaultRequest: Decodable {
    let key: String
    let op: String
}
private struct OpenUrlRequest: Decodable {
    let key: String
}
private struct PngRequest: Decodable {
    let generation: UInt64
    let filename: String
    let base64Png: String
    let bookKey: String?
    let scopeKey: String?
}
private struct ShareScope: Decodable {
    let generation: UInt64
    let bookKey: String?
    let scopeKey: String?

    var isValid: Bool {
        [bookKey, scopeKey].compactMap { $0 }.allSatisfy {
            !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        }
    }

    func matches(_ target: ShareScope) -> Bool {
        (target.bookKey == nil || target.bookKey == bookKey) &&
            (target.scopeKey == nil || target.scopeKey == scopeKey)
    }
}
private struct BackupRequest: Decodable {
    let path: String
}
private struct FileShareRequest: Decodable {
    let path: String
    let filename: String?
    let mimeType: String?
}

// The sheet retains this reply through its completion handler, never the other way around.
private final class PngShareReply: NSObject, UIAdaptivePresentationControllerDelegate {
    private var pending: Invoke?
    private weak var sheet: UIActivityViewController?
    private let scope: ShareScope
    private var revoked = false

    init(_ invoke: Invoke, sheet: UIActivityViewController, scope: ShareScope) {
        pending = invoke
        self.sheet = sheet
        self.scope = scope
    }

    func cancel(matching target: ShareScope) {
        guard pending != nil, scope.generation < target.generation, scope.matches(target) else { return }
        revoked = true
        finish(false)
        dismissIfRevoked()
    }

    func dismissIfRevoked() {
        // UIKit can ignore dismissal during presentation. Retry from its completion.
        guard revoked, let sheet = sheet, !sheet.isBeingPresented, !sheet.isBeingDismissed else { return }
        sheet.dismiss(animated: false)
    }

    func finish(_ done: Bool, error: Error? = nil) {
        guard let invoke = pending else { return }
        pending = nil
        if error != nil {
            invoke.reject("Could not share PNG")
            return
        }
        invoke.resolve(["status": done ? "completed" : "cancelled", "shared": done,
                        "completed": done, "cancelled": !done])
    }

    func presentationControllerDidDismiss(_ presentationController: UIPresentationController) {
        finish(false)
    }

    deinit {
        // Programmatic dismissal can drop the handler without either UIKit callback.
        if let invoke = pending {
            DispatchQueue.main.async {
                invoke.resolve(["status": "cancelled", "shared": false,
                                "completed": false, "cancelled": true])
            }
        }
    }
}

final class SystemChromePlugin: Plugin, UIDocumentPickerDelegate {
    private weak var web: WKWebView?
    private var revision: Int64 = -1
    private var lastChrome: ChromeState?
    private var keyboard: CGRect = .null
    private var openingUrl = false
    private var pendingBackup: Invoke?
    private var pendingExportFilename: String?
    private weak var activeShare: PngShareReply?
    // Clear can arrive on a plugin thread while UIKit is constructing the sheet.
    private let shareLock = NSLock()
    private var shareGeneration: UInt64 = 0
    private let netLock = NSLock()
    private var pathMonitor: NWPathMonitor?
    private var currentNetworkType = "unknown"
    private var currentMetered = false
    private var currentVpnActive = false

    private func deliver(_ scope: ShareScope, invoke: Invoke, action: () -> Void) {
        shareLock.lock()
        defer { shareLock.unlock() }
        guard scope.generation >= shareGeneration, ps_begin_png(scope.generation) else {
            invoke.reject("PNG expired")
            return
        }
        defer { ps_end_png() }
        action()
    }

    override func load(webview: WKWebView) {
        web = webview
        webview.scrollView.contentInsetAdjustmentBehavior = .never
        let center = NotificationCenter.default
        center.removeObserver(self)
        for name in [UIResponder.keyboardWillChangeFrameNotification, UIResponder.keyboardWillHideNotification,
                     UIDevice.orientationDidChangeNotification, UIApplication.didBecomeActiveNotification,
                     UIScene.didActivateNotification, UIWindow.didBecomeKeyNotification] {
            center.addObserver(self, selector: #selector(refresh(_:)), name: name, object: nil)
        }
        startNetworkMonitor()
    }

    private func startNetworkMonitor() {
        netLock.lock()
        if pathMonitor != nil {
            netLock.unlock()
            return
        }
        let monitor = NWPathMonitor()
        pathMonitor = monitor
        netLock.unlock()

        monitor.pathUpdateHandler = { [weak self] path in
            guard let self = self else { return }
            let netType: String
            if path.status != .satisfied {
                netType = "offline"
            } else if path.usesInterfaceType(.wifi) {
                netType = "wifi"
            } else if path.usesInterfaceType(.wiredEthernet) {
                netType = "ethernet"
            } else if path.usesInterfaceType(.cellular) {
                netType = "cellular"
            } else {
                netType = "unknown"
            }
            let metered = path.isExpensive || path.isConstrained
            let vpn = Self.detectActiveVpnInterface()
            self.netLock.lock()
            self.currentNetworkType = netType
            self.currentMetered = metered
            self.currentVpnActive = vpn
            self.netLock.unlock()
            let payload = self.buildNetworkSnapshot()
            DispatchQueue.main.async {
                if let data = try? JSONSerialization.data(withJSONObject: payload),
                   let json = String(data: data, encoding: .utf8) {
                    self.web?.evaluateJavaScript(
                        "window.dispatchEvent(new CustomEvent('ps-native-network-changed',{detail:\(json)}))",
                        completionHandler: nil
                    )
                }
            }
        }
        monitor.start(queue: DispatchQueue(label: "com.powlshaw.network.monitor", qos: .utility))
    }

    private static func detectActiveVpnInterface() -> Bool {
        var ifaddr: UnsafeMutablePointer<ifaddrs>?
        guard getifaddrs(&ifaddr) == 0, let first = ifaddr else { return false }
        defer { freeifaddrs(ifaddr) }
        var cursor: UnsafeMutablePointer<ifaddrs>? = first
        while let current = cursor {
            let flags = Int32(current.pointee.ifa_flags)
            let isUp = (flags & IFF_UP) != 0 && (flags & IFF_RUNNING) != 0
            if isUp, let namePtr = current.pointee.ifa_name {
                let name = String(cString: namePtr)
                if name.hasPrefix("utun") || name.hasPrefix("ipsec") || name.hasPrefix("ppp") {
                    if let addr = current.pointee.ifa_addr,
                       addr.pointee.sa_family == UInt8(AF_INET) || addr.pointee.sa_family == UInt8(AF_INET6) {
                        return true
                    }
                }
            }
            cursor = current.pointee.ifa_next
        }
        return false
    }

    private func buildNetworkSnapshot() -> [String: Any] {
        netLock.lock()
        let networkType = currentNetworkType
        let metered = currentMetered
        let vpnActive = currentVpnActive || Self.detectActiveVpnInterface()
        netLock.unlock()

        var httpProxy: Any = NSNull()
        var httpsProxy: Any = NSNull()
        var socksProxy: Any = NSNull()
        var pacUrl: Any = NSNull()
        var bypassList: [String] = []

        if let settings = CFNetworkCopySystemProxySettings()?.takeRetainedValue() as? [String: Any] {
            if let enabled = settings[kCFNetworkProxiesHTTPEnable as String] as? NSNumber,
               enabled.intValue != 0,
               let host = settings[kCFNetworkProxiesHTTPProxy as String] as? String,
               let port = settings[kCFNetworkProxiesHTTPPort as String] as? NSNumber,
               !host.isEmpty, port.intValue > 0 {
                httpProxy = "http://\(host):\(port.intValue)"
            }
            if let enabled = settings["HTTPSEnable"] as? NSNumber,
               enabled.intValue != 0,
               let host = settings["HTTPSProxy"] as? String,
               let port = settings["HTTPSPort"] as? NSNumber,
               !host.isEmpty, port.intValue > 0 {
                httpsProxy = "http://\(host):\(port.intValue)"
            }
            if let enabled = settings["SOCKSEnable"] as? NSNumber,
               enabled.intValue != 0,
               let host = settings["SOCKSProxy"] as? String,
               let port = settings["SOCKSPort"] as? NSNumber,
               !host.isEmpty, port.intValue > 0 {
                socksProxy = "socks5h://\(host):\(port.intValue)"
            }
            if let enabled = settings[kCFNetworkProxiesProxyAutoConfigEnable as String] as? NSNumber,
               enabled.intValue != 0,
               let pac = settings[kCFNetworkProxiesProxyAutoConfigURLString as String] as? String,
               !pac.isEmpty {
                pacUrl = pac
            }
            if let list = settings["ExceptionsList"] as? [String] {
                bypassList = list
            }
        }

        return [
            "networkType": networkType,
            "metered": metered,
            "vpnActive": vpnActive,
            "httpProxy": httpProxy,
            "httpsProxy": httpsProxy,
            "socksProxy": socksProxy,
            "pacUrl": pacUrl,
            "bypassList": bypassList,
            "source": "ios"
        ]
    }

    @objc func getNetworkSnapshot(_ invoke: Invoke) {
        invoke.resolve(buildNetworkSnapshot())
    }

    @objc private func refresh(_ notification: Notification) {
        if let screen = notification.object as? UIScreen, let window = web?.window,
           screen !== window.screen { return }
        if notification.name == UIResponder.keyboardWillHideNotification {
            keyboard = .null
        } else if let rect = notification.userInfo?[UIResponder.keyboardFrameEndUserInfoKey] as? CGRect {
            keyboard = rect
        }
        if let scene = notification.object as? UIScene, scene !== web?.window?.windowScene { return }
        let lifecycle = notification.name != UIResponder.keyboardWillChangeFrameNotification &&
            notification.name != UIResponder.keyboardWillHideNotification
        DispatchQueue.main.async {
            if lifecycle, let state = self.lastChrome { self.reconcileStatus(state) }
            self.publish()
        }
    }

    private func publish() {
        guard let web = web, let window = web.window else { return }
        let safe = window.safeAreaInsets
        var overlap: CGFloat = 0
        if !keyboard.isNull {
            let frame = window.convert(keyboard, from: window.screen.coordinateSpace)
            let covered = window.bounds.intersection(frame)
            if !covered.isEmpty && frame.maxY >= window.bounds.maxY {
                overlap = web.bounds.intersection(web.convert(covered, from: window)).height
            }
        }
        let values = [safe.top, safe.right, safe.bottom, safe.left, overlap]
        web.evaluateJavaScript("""
        ['native-safe-top','native-safe-right','native-safe-bottom','native-safe-left','ime-bottom']
          .forEach((key,i)=>document.documentElement?.style.setProperty('--ps-'+key,\(values)[i]+'px'))
        """, completionHandler: nil)
    }

    private var statusHidden: Bool? {
        web?.window?.windowScene?.statusBarManager?.isStatusBarHidden
    }

    @objc func chromeStatus(_ invoke: Invoke) {
        DispatchQueue.main.async {
            if let hidden = self.statusHidden { invoke.resolve(["hidden": hidden]) }
            else { invoke.resolve() }
        }
    }

    private func reconcileStatus(_ state: ChromeState) {
        guard web?.window?.windowScene?.activationState == .foregroundActive else { return }
        UIApplication.shared.setStatusBarStyle(state.isDarkIcons ? .darkContent : .lightContent, animated: false)
        if statusHidden != state.hideStatusBar || lastChrome?.hideStatusBar != state.hideStatusBar {
            UIApplication.shared.setStatusBarHidden(state.hideStatusBar, with: .none)
        }
    }

    @objc func chrome(_ invoke: Invoke) throws {
        let state = try invoke.parseArgs(ChromeState.self)
        guard let rgb = UInt32(state.surfaceHex.dropFirst(), radix: 16) else {
            invoke.reject("Invalid color")
            return
        }
        DispatchQueue.main.async {
            if state.revision >= self.revision {
                self.revision = state.revision
                let color = UIColor(red: CGFloat(rgb >> 16) / 255, green: CGFloat((rgb >> 8) & 255) / 255,
                                    blue: CGFloat(rgb & 255) / 255, alpha: 1)
                UIView.performWithoutAnimation {
                    self.web?.isOpaque = false
                    self.web?.backgroundColor = color
                    self.web?.scrollView.backgroundColor = color
                    self.web?.window?.backgroundColor = color
                    if state.reconcile || self.lastChrome?.hideStatusBar != state.hideStatusBar ||
                        self.lastChrome?.isDarkIcons != state.isDarkIcons {
                        self.reconcileStatus(state)
                    }
                    self.lastChrome = state
                }
                self.publish()
            }
            invoke.resolve()
        }
    }

    @objc func openUrl(_ invoke: Invoke) throws {
        let raw = try invoke.parseArgs(OpenUrlRequest.self).key
        // Match native::open_external_url before Foundation can percent-encode invalid input.
        let forbidden = CharacterSet.whitespacesAndNewlines.union(.controlCharacters)
            .union(CharacterSet(charactersIn: "\"'<>"))
        guard raw.hasPrefix("https://powlshaw.com/") ||
                raw.hasPrefix("https://github.com/Tzimtzum414/PowlShaw/") ||
                raw.hasPrefix("https://accounts.google.com/o/oauth2/") ||
                raw.hasPrefix("https://login.microsoftonline.com/common/oauth2/v2.0/authorize?"),
              raw.rangeOfCharacter(from: forbidden) == nil,
              let url = URL(string: raw), url.scheme == "https" else {
            invoke.reject("Unsupported update URL")
            return
        }
        DispatchQueue.main.async {
            guard !self.openingUrl, UIApplication.shared.applicationState == .active else {
                invoke.reject("Cannot open update URL now")
                return
            }
            self.openingUrl = true
            UIApplication.shared.open(url, options: [:]) { opened in
                self.openingUrl = false
                if opened {
                    invoke.resolve()
                } else {
                    invoke.reject("Could not open update URL")
                }
            }
        }
    }

    @objc func lookup(_ invoke: Invoke) throws {
        let term = try invoke.parseArgs(VaultRequest.self).key
        DispatchQueue.main.async { [weak self] in
            guard let root = self?.web?.window?.rootViewController,
                  root.presentedViewController == nil,
                  UIReferenceLibraryViewController.dictionaryHasDefinition(forTerm: term) else {
                invoke.resolve(["opened": false])
                return
            }
            root.present(UIReferenceLibraryViewController(term: term), animated: true)
            invoke.resolve(["opened": true])
        }
    }

    private func readPng(_ invoke: Invoke) throws -> (UIImage, ShareScope)? {
        let request = try invoke.parseArgs(PngRequest.self)
        let scope = ShareScope(generation: request.generation, bookKey: request.bookKey, scopeKey: request.scopeKey)
        guard scope.isValid, request.filename.hasSuffix(".png"), request.base64Png.utf8.count <= 22_369_624,
              let data = Data(base64Encoded: request.base64Png), data.count <= 16_777_216,
              data.starts(with: [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]),
              let image = UIImage(data: data) else {
            invoke.reject("Invalid PNG")
            return nil
        }
        return (image, scope)
    }

    @objc func copyPng(_ invoke: Invoke) throws {
        guard let (image, scope) = try readPng(invoke) else { return }
        DispatchQueue.main.async {
            self.deliver(scope, invoke: invoke) {
                UIPasteboard.general.image = image
                invoke.resolve(["copied": true])
            }
        }
    }

    @objc func sharePng(_ invoke: Invoke) throws {
        guard let (image, scope) = try readPng(invoke) else { return }
        DispatchQueue.main.async { [weak self] in
            guard let self = self, UIApplication.shared.applicationState == .active,
                  let presenter = self.web?.window?.rootViewController,
                  !presenter.isBeingDismissed, presenter.presentedViewController == nil,
                  let source = presenter.viewIfLoaded, source.window != nil else {
                invoke.reject("Share sheet unavailable")
                return
            }
            let sheet = UIActivityViewController(activityItems: [image], applicationActivities: nil)
            if let popover = sheet.popoverPresentationController {
                popover.sourceView = source
                popover.sourceRect = CGRect(x: source.bounds.midX, y: source.bounds.midY, width: 1, height: 1)
                popover.permittedArrowDirections = []
            }
            self.deliver(scope, invoke: invoke) {
                let reply = PngShareReply(invoke, sheet: sheet, scope: scope)
                sheet.presentationController?.delegate = reply
                sheet.completionWithItemsHandler = { _, done, _, error in
                    // Serialize activity completion with the presentation delegate's dismissal.
                    DispatchQueue.main.async { reply.finish(done, error: error) }
                }
                self.activeShare = reply
                presenter.present(sheet, animated: true) { reply.dismissIfRevoked() }
            }
        }
    }

    @objc func clearShareCache(_ invoke: Invoke) throws {
        let target = try invoke.parseArgs(ShareScope.self)
        guard target.isValid else {
            invoke.reject("Invalid share scope")
            return
        }
        shareLock.lock()
        shareGeneration = max(shareGeneration, target.generation)
        shareLock.unlock()
        DispatchQueue.main.async { [weak self] in
            // PNGs go straight to UIKit in memory. Only the pending sheet is ours to
            // retract. Never remove pasteboard contents, saved photos or other files.
            self?.activeShare?.cancel(matching: target)
            invoke.resolve(["cleared": true])
        }
    }

    @objc func root(_ invoke: Invoke) throws {
        var url = try FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask,
                                              appropriateFor: nil, create: true)
        var flags = URLResourceValues()
        flags.isExcludedFromBackup = true
        try url.setResourceValues(flags)
        invoke.resolve(["path": url.path])
    }

    // Export the complete staged file. The generic save dialog exports an
    // empty placeholder and requires writing through the returned URL.
    @objc func exportBackup(_ invoke: Invoke) throws {
        let request = try invoke.parseArgs(BackupRequest.self)
        let source = URL(fileURLWithPath: request.path).resolvingSymlinksInPath()
        let directory = source.deletingLastPathComponent()
        let storage = try FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask,
                                                  appropriateFor: nil, create: false)
        guard directory.deletingLastPathComponent().path == storage.resolvingSymlinksInPath().path,
              directory.lastPathComponent.hasPrefix(".backup-"), ["psv3", "md", "txt", "json"].contains(source.pathExtension),
              FileManager.default.isReadableFile(atPath: source.path) else {
            invoke.reject("Backup unavailable")
            return
        }
        DispatchQueue.main.async {
            guard self.pendingBackup == nil, let presenter = self.web?.window?.rootViewController,
                  presenter.presentedViewController == nil else {
                invoke.reject("Backup picker unavailable")
                return
            }
            let picker: UIDocumentPickerViewController
            if #available(iOS 14.0, *) {
                picker = UIDocumentPickerViewController(forExporting: [source], asCopy: true)
            } else {
                picker = UIDocumentPickerViewController(url: source, in: .exportToService)
            }
            self.pendingBackup = invoke
            picker.delegate = self
            picker.modalPresentationStyle = .fullScreen
            presenter.present(picker, animated: true)
        }
    }

    func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
        let filename = pendingExportFilename
        defer {
            pendingBackup = nil
            pendingExportFilename = nil
        }
        guard !urls.isEmpty else {
            pendingBackup?.reject("Export failed")
            return
        }
        if let filename = filename {
            pendingBackup?.resolve([
                "exported": true,
                "cancelled": false,
                "filename": filename,
            ])
        } else {
            pendingBackup?.resolve()
        }
    }

    func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) {
        let isDocExport = pendingExportFilename != nil
        let invoke = pendingBackup
        pendingBackup = nil
        pendingExportFilename = nil
        if isDocExport {
            invoke?.resolve(["exported": false, "cancelled": true])
        } else {
            invoke?.reject("Backup export cancelled")
        }
    }

    private func stagedShareUrl(_ rawPath: String) throws -> URL? {
        let source = URL(fileURLWithPath: rawPath).resolvingSymlinksInPath()
        let shareRoot = try FileManager.default
            .url(for: .cachesDirectory, in: .userDomainMask, appropriateFor: nil, create: false)
            .resolvingSymlinksInPath()
            .appendingPathComponent("share", isDirectory: true)
        let prefix = shareRoot.path.hasSuffix("/") ? shareRoot.path : shareRoot.path + "/"
        guard source.path.hasPrefix(prefix) else { return nil }
        var isDir: ObjCBool = false
        guard FileManager.default.fileExists(atPath: source.path, isDirectory: &isDir),
              !isDir.boolValue,
              FileManager.default.isReadableFile(atPath: source.path) else {
            return nil
        }
        return source
    }

    @objc func shareFile(_ invoke: Invoke) throws {
        let request = try invoke.parseArgs(FileShareRequest.self)
        guard let source = try stagedShareUrl(request.path) else {
            invoke.reject("Share file unavailable")
            return
        }
        let filename = request.filename ?? source.lastPathComponent
        DispatchQueue.main.async { [weak self] in
            guard let self = self, UIApplication.shared.applicationState == .active,
                  let presenter = self.web?.window?.rootViewController,
                  !presenter.isBeingDismissed, presenter.presentedViewController == nil,
                  let sourceView = presenter.viewIfLoaded, sourceView.window != nil else {
                invoke.reject("Share sheet unavailable")
                return
            }
            let sheet = UIActivityViewController(activityItems: [source], applicationActivities: nil)
            if let popover = sheet.popoverPresentationController {
                popover.sourceView = sourceView
                popover.sourceRect = CGRect(x: sourceView.bounds.midX, y: sourceView.bounds.midY, width: 1, height: 1)
                popover.permittedArrowDirections = []
            }
            sheet.completionWithItemsHandler = { _, completed, _, error in
                DispatchQueue.main.async {
                    if let error = error {
                        invoke.reject(error.localizedDescription)
                    } else {
                        invoke.resolve([
                            "exported": completed,
                            "cancelled": !completed,
                            "filename": filename,
                        ])
                    }
                }
            }
            presenter.present(sheet, animated: true)
        }
    }

    @objc func exportDocument(_ invoke: Invoke) throws {
        let request = try invoke.parseArgs(FileShareRequest.self)
        guard let source = try stagedShareUrl(request.path) else {
            invoke.reject("Export file unavailable")
            return
        }
        DispatchQueue.main.async {
            guard self.pendingBackup == nil, let presenter = self.web?.window?.rootViewController,
                  presenter.presentedViewController == nil else {
                invoke.reject("Document picker unavailable")
                return
            }
            let picker: UIDocumentPickerViewController
            if #available(iOS 14.0, *) {
                picker = UIDocumentPickerViewController(forExporting: [source], asCopy: true)
            } else {
                picker = UIDocumentPickerViewController(url: source, in: .exportToService)
            }
            self.pendingBackup = invoke
            self.pendingExportFilename = request.filename ?? source.lastPathComponent
            picker.delegate = self
            picker.modalPresentationStyle = .fullScreen
            presenter.present(picker, animated: true)
        }
    }

    @objc func vault(_ invoke: Invoke) throws {
        let request = try invoke.parseArgs(VaultRequest.self)
        guard request.op == "legacy", request.key.hasPrefix("device_token_") ||
            request.key.hasPrefix("byos_refresh_") else {
            invoke.reject("Unsupported key")
            return
        }
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrAccount as String: "capacitor-storage_" + request.key,
            kSecAttrSynchronizable as String: kSecAttrSynchronizableAny,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne
        ]
        var result: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        if status == errSecItemNotFound {
            invoke.resolve()
        } else if status == errSecSuccess, let data = result as? Data,
                  let value = String(data: data, encoding: .utf8) {
            invoke.resolve(["value": value])
        } else {
            invoke.reject("Keychain unavailable")
        }
    }
}

@_cdecl("init_plugin_system_chrome")
public func initSystemChrome() -> Plugin { SystemChromePlugin() }
