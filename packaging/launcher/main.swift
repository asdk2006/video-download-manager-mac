// YouTube Download Manager - menu bar app.
// Starts the bundled helper (a frozen Python program) in the background, shows a menu bar icon,
// and opens the dashboard in Chrome. No Terminal needed.

import Cocoa

let bundleID = "com.local.youtube-download-manager"
let agentLabel = "com.local.youtube-download-manager"
let port = ProcessInfo.processInfo.environment["DLM_PORT"] ?? "8765"
let baseURL = "http://127.0.0.1:\(port)"
let fm = FileManager.default
let supportDir = fm.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
    .appendingPathComponent("YouTube Download Manager")
let extensionDir = fm.homeDirectoryForCurrentUser.appendingPathComponent("YouTube Download Manager Extension")
let launchAgentURL = fm.homeDirectoryForCurrentUser
    .appendingPathComponent("Library/LaunchAgents/\(agentLabel).plist")

final class AppDelegate: NSObject, NSApplicationDelegate {
    var statusItem: NSStatusItem!
    let statusLine = NSMenuItem(title: "Starting…", action: nil, keyEquivalent: "")
    var loginItem: NSMenuItem!

    var helper: Process?
    var attached = false            // using a helper somebody else started (e.g. from Terminal)
    var quitting = false
    var restarts = 0
    var ready = false
    var wantsDashboard = false
    var didInitialOpen = false
    var downloadDir: String?
    var missedPolls = 0
    let background = CommandLine.arguments.contains("--background")   // started at login: stay quiet

    // MARK: lifecycle

    func applicationDidFinishLaunching(_ notification: Notification) {
        let me = ProcessInfo.processInfo.processIdentifier
        if NSRunningApplication.runningApplications(withBundleIdentifier: bundleID)
            .contains(where: { $0.processIdentifier != me }) {
            NSApp.terminate(nil)            // already running
            return
        }
        try? fm.createDirectory(at: supportDir, withIntermediateDirectories: true)

        statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        if let button = statusItem.button {
            let img = NSImage(systemSymbolName: "arrow.down.circle", accessibilityDescription: "Download Manager")
            img?.isTemplate = true
            button.image = img
            button.imagePosition = .imageLeading
        }
        buildMenu()
        refreshLaunchAgentPathIfNeeded()
        registerChromeLauncher()
        wantsDashboard = !background

        ping { [weak self] alive in
            guard let self = self else { return }
            if alive { self.attached = true } else { self.spawnHelper() }
        }
        Timer.scheduledTimer(withTimeInterval: 2.0, repeats: true) { [weak self] _ in self?.poll() }
        poll()
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        // user double-clicked the app again
        if ready { openDashboard() } else { wantsDashboard = true }
        return false
    }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        quitting = true
        if let p = helper, p.isRunning {
            p.terminate()                   // SIGTERM: the helper pauses running downloads and exits
            DispatchQueue.global().asyncAfter(deadline: .now() + 12) {
                if p.isRunning { kill(p.processIdentifier, SIGKILL) }
            }
            return .terminateLater
        }
        return .terminateNow
    }

    // MARK: helper process

    func spawnHelper() {
        guard let res = Bundle.main.resourceURL else { return }
        let exe = res.appendingPathComponent("helper/ytdm-helper")
        guard fm.isExecutableFile(atPath: exe.path) else {
            showError("The helper program is missing from the app. Please reinstall.")
            return
        }
        let logURL = supportDir.appendingPathComponent("helper.log")
        if let size = (try? fm.attributesOfItem(atPath: logURL.path))?[.size] as? Int, size > 1_000_000 {
            try? fm.removeItem(at: logURL)
        }
        if !fm.fileExists(atPath: logURL.path) { fm.createFile(atPath: logURL.path, contents: nil) }

        let p = Process()
        p.executableURL = exe
        var env = ProcessInfo.processInfo.environment
        env["DLM_PORT"] = port
        env["DLM_DATA_DIR"] = supportDir.path
        env["DLM_BIN_DIR"] = supportDir.appendingPathComponent("tools").path
        env["DLM_BUNDLED_BIN"] = res.appendingPathComponent("bin").path
        env["DLM_WEB_DIR"] = res.appendingPathComponent("web").path
        p.environment = env
        if let fh = try? FileHandle(forWritingTo: logURL) {
            fh.seekToEndOfFile()
            p.standardOutput = fh
            p.standardError = fh
        }
        p.terminationHandler = { [weak self] proc in
            DispatchQueue.main.async { self?.helperExited(proc) }
        }
        do {
            try p.run()
            helper = p
        } catch {
            showError("Could not start the helper: \(error.localizedDescription)")
        }
    }

    func helperExited(_ proc: Process) {
        if quitting {
            NSApp.reply(toApplicationShouldTerminate: true)
            return
        }
        ready = false
        guard restarts < 5 else {
            statusLine.title = "Helper stopped. Choose Quit and reopen the app."
            return
        }
        restarts += 1
        DispatchQueue.main.asyncAfter(deadline: .now() + 2) { [weak self] in self?.spawnHelper() }
    }

    // MARK: talking to the helper

    func request(_ path: String, timeout: TimeInterval = 1.5, _ done: @escaping (Data?) -> Void) {
        guard let url = URL(string: baseURL + path) else { return done(nil) }
        var req = URLRequest(url: url)
        req.timeoutInterval = timeout
        URLSession.shared.dataTask(with: req) { data, resp, _ in
            let ok = (resp as? HTTPURLResponse)?.statusCode == 200
            DispatchQueue.main.async { done(ok ? data : nil) }
        }.resume()
    }

    func ping(_ done: @escaping (Bool) -> Void) {
        request("/api/ping") { done($0 != nil) }
    }

    func poll() {
        request("/api/state") { [weak self] data in
            guard let self = self else { return }
            guard let data = data,
                  let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
                self.ready = false
                self.statusLine.title = self.quitting ? "Quitting…" : "Starting…"
                self.statusItem.button?.title = ""
                // We were using a helper started elsewhere (e.g. Terminal) and it went away: start our own.
                self.missedPolls += 1
                if self.attached && self.helper == nil && !self.quitting && self.missedPolls >= 2 {
                    self.attached = false
                    self.spawnHelper()
                }
                return
            }
            self.missedPolls = 0
            self.ready = true
            self.restarts = 0
            let items = json["items"] as? [[String: Any]] ?? []
            let active = items.filter { ["starting", "downloading", "processing"].contains($0["status"] as? String ?? "") }.count
            let waiting = items.filter { ($0["status"] as? String) == "queued" }.count
            if let s = json["settings"] as? [String: Any] { self.downloadDir = s["download_dir"] as? String }
            self.statusItem.button?.title = active > 0 ? " \(active)" : ""
            self.statusLine.title = active > 0
                ? "\(active) downloading" + (waiting > 0 ? ", \(waiting) waiting" : "")
                : (waiting > 0 ? "\(waiting) waiting" : "Ready")

            if !self.didInitialOpen {
                self.didInitialOpen = true
                if self.wantsDashboard { self.openDashboard() }
                if !self.background { self.maybeShowWelcome() }
            } else if self.wantsDashboard {
                self.openDashboard()
            }
        }
    }

    // MARK: menu

    func menuItem(_ title: String, _ action: Selector, _ key: String = "") -> NSMenuItem {
        let item = NSMenuItem(title: title, action: action, keyEquivalent: key)
        item.target = self
        return item
    }

    func buildMenu() {
        let menu = NSMenu()
        statusLine.isEnabled = false
        menu.addItem(statusLine)
        menu.addItem(.separator())
        menu.addItem(menuItem("Open Dashboard", #selector(openDashboardAction), "d"))
        menu.addItem(menuItem("Open Downloads Folder", #selector(openDownloads)))
        menu.addItem(.separator())
        menu.addItem(menuItem("Set Up Chrome Extension…", #selector(setupExtension)))
        loginItem = menuItem("Start at Login", #selector(toggleLogin))
        loginItem.state = fm.fileExists(atPath: launchAgentURL.path) ? .on : .off
        menu.addItem(loginItem)
        menu.addItem(.separator())
        menu.addItem(menuItem("Quit YouTube Download Manager", #selector(quitAction), "q"))
        statusItem.menu = menu
    }

    @objc func openDashboardAction() { openDashboard() }
    @objc func quitAction() { NSApp.terminate(nil) }

    func openDashboard() {
        wantsDashboard = false
        openURL(baseURL + "/")
    }

    @objc func openDownloads() {
        let path = downloadDir ?? fm.homeDirectoryForCurrentUser.appendingPathComponent("Downloads/YouTube").path
        try? fm.createDirectory(atPath: path, withIntermediateDirectories: true)
        NSWorkspace.shared.open(URL(fileURLWithPath: path))
    }

    /// Open in Chrome when it is installed (the extension needs Chrome anyway), else the default browser.
    func openURL(_ string: String) {
        guard let url = URL(string: string) else { return }
        if let chrome = NSWorkspace.shared.urlForApplication(withBundleIdentifier: "com.google.Chrome") {
            NSWorkspace.shared.open([url], withApplicationAt: chrome, configuration: NSWorkspace.OpenConfiguration())
        } else {
            NSWorkspace.shared.open(url)
        }
    }

    // MARK: Chrome extension

    /// Tell Chrome how to open this app, so the extension's Download button works while the app is closed.
    /// Only our extension id is allowed to use it.
    func registerChromeLauncher() {
        guard let script = Bundle.main.resourceURL?.appendingPathComponent("native-host.sh").path else { return }
        // Running straight from the DMG: that path disappears on eject, so wait until the app is installed.
        if script.hasPrefix("/Volumes/") || script.contains("/AppTranslocation/") { return }
        let name = "com.local.youtube_download_manager"
        let dir = fm.homeDirectoryForCurrentUser
            .appendingPathComponent("Library/Application Support/Google/Chrome/NativeMessagingHosts")
        let manifest: [String: Any] = [
            "name": name,
            "description": "Opens YouTube Download Manager",
            "path": script,
            "type": "stdio",
            "allowed_origins": ["chrome-extension://gecdpmffccfllohdalakhfnfjdaokljf/"],
        ]
        do {
            try fm.createDirectory(at: dir, withIntermediateDirectories: true)
            let data = try JSONSerialization.data(withJSONObject: manifest, options: [.prettyPrinted, .withoutEscapingSlashes])
            try data.write(to: dir.appendingPathComponent(name + ".json"), options: .atomic)
        } catch {
            NSLog("Could not register the Chrome launcher: \(error)")
        }
    }

    @objc func setupExtension() {
        guard let src = Bundle.main.resourceURL?.appendingPathComponent("extension") else { return }
        do {
            if fm.fileExists(atPath: extensionDir.path) { try fm.removeItem(at: extensionDir) }
            try fm.copyItem(at: src, to: extensionDir)
        } catch {
            showError("Could not copy the extension: \(error.localizedDescription)")
            return
        }
        NSWorkspace.shared.activateFileViewerSelecting([extensionDir])
        openURL("chrome://extensions")

        NSApp.activate(ignoringOtherApps: true)
        let alert = NSAlert()
        alert.messageText = "Add the extension to Chrome"
        alert.informativeText = """
        A Finder window and Chrome's extensions page just opened.

        1. In Chrome, turn on “Developer mode” (top right).
        2. Click “Load unpacked”.
        3. Choose the folder “YouTube Download Manager Extension” (in your home folder) and click Select.

        Then open a YouTube video: a blue Download button appears under it.
        """
        alert.addButton(withTitle: "Done")
        alert.runModal()
    }

    func maybeShowWelcome() {
        let marker = supportDir.appendingPathComponent("welcome-shown")
        if fm.fileExists(atPath: marker.path) { return }
        fm.createFile(atPath: marker.path, contents: nil)
        NSApp.activate(ignoringOtherApps: true)
        let alert = NSAlert()
        alert.messageText = "YouTube Download Manager is running"
        alert.informativeText = """
        Look for the download icon in the menu bar (top right of your screen). The app keeps running there.

        To download straight from YouTube, add the Chrome extension now. You can also paste links into the dashboard.
        """
        alert.addButton(withTitle: "Add Chrome Extension…")
        alert.addButton(withTitle: "Later")
        if alert.runModal() == .alertFirstButtonReturn { setupExtension() }
    }

    // MARK: start at login (a per-user LaunchAgent, no admin rights needed)

    func launchAgentContents() -> [String: Any] {
        return [
            "Label": agentLabel,
            "ProgramArguments": [Bundle.main.executablePath ?? "", "--background"],
            "RunAtLoad": true,
        ]
    }

    func writeLaunchAgent() throws {
        try fm.createDirectory(at: launchAgentURL.deletingLastPathComponent(), withIntermediateDirectories: true)
        let data = try PropertyListSerialization.data(fromPropertyList: launchAgentContents(), format: .xml, options: 0)
        try data.write(to: launchAgentURL)
    }

    /// If the app was moved, keep an existing login item pointing at the right place.
    func refreshLaunchAgentPathIfNeeded() {
        if fm.fileExists(atPath: launchAgentURL.path) { try? writeLaunchAgent() }
    }

    @objc func toggleLogin() {
        if fm.fileExists(atPath: launchAgentURL.path) {
            try? fm.removeItem(at: launchAgentURL)
            loginItem.state = .off
        } else {
            do { try writeLaunchAgent(); loginItem.state = .on }
            catch { showError("Could not set up start at login: \(error.localizedDescription)") }
        }
    }

    // MARK: misc

    func showError(_ text: String) {
        NSApp.activate(ignoringOtherApps: true)
        let alert = NSAlert()
        alert.alertStyle = .warning
        alert.messageText = "YouTube Download Manager"
        alert.informativeText = text
        alert.runModal()
    }
}

let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.setActivationPolicy(.accessory)      // menu bar only: no Dock icon
app.run()
