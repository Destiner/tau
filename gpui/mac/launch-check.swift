// Hosted Mac only. Open the exact new bundle through Launch Services, never by name.
import AppKit
import Darwin

func require(_ condition: Bool, _ stage: String) {
    if !condition {
        print("Launch check failed: \(stage)")
        exit(1)
    }
}

func wait(_ ready: () -> Bool) -> Bool {
    let deadline = Date().addingTimeInterval(25)
    while !ready() {
        if Date() >= deadline { return false }
        RunLoop.current.run(until: Date().addingTimeInterval(0.1))
    }
    return true
}

func hasWindow(_ pid: pid_t) -> Bool {
    guard let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else { return false }
    return windows.contains { window in
        window[kCGWindowOwnerPID as String] as? pid_t == pid &&
            window[kCGWindowLayer as String] as? Int == 0
    }
}

let env = ProcessInfo.processInfo.environment
require(env["GITHUB_ACTIONS"] == "true" && env["TAU_MAC_HOST"] == "github-hosted", "runner")
let preview = CommandLine.arguments.dropFirst().elementsEqual(["--preview"])
let id = preview ? "com.destiner.tau.gpui" : "com.destiner.tau"
let url = preview
    ? FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Applications/Tau GPUI.app", isDirectory: true)
    : URL(fileURLWithPath: "gpui/target/bundle/Tau.app", isDirectory: true).standardizedFileURL
let bundle = Bundle(url: url)
require(bundle?.bundleIdentifier == id, "identity")
require(bundle?.executableURL?.lastPathComponent == (preview ? "TauGPUI" : "tau"), "executable")
let scratch = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
try FileManager.default.createDirectory(at: scratch, withIntermediateDirectories: false)
defer { try? FileManager.default.removeItem(at: scratch) }
// Foundation can shorten /private/var to /var. The native journal requires
// exactly the physical path returned by realpath, including that prefix.
guard let physical = Darwin.realpath(scratch.path, nil) else {
    print("Launch check failed: temporary home")
    exit(1)
}
let path = String(cString: physical)
free(physical)
if scratch.resolvingSymlinksInPath().path != path {
    print("Launch Services: corrected noncanonical temporary home")
}
let home = URL(fileURLWithPath: path, isDirectory: true)
require(home.path == path, "physical home")
let recovery = home.appendingPathComponent("Library/Application Support/tau/gpui", isDirectory: true)
for _ in 0..<2 {
    require(NSRunningApplication.runningApplications(withBundleIdentifier: id).isEmpty, "already running")
    var launched: NSRunningApplication?
    let config = NSWorkspace.OpenConfiguration()
    config.createsNewApplicationInstance = true
    config.environment = ["HOME": home.path, "PI_CODING_AGENT_DIR": home.appendingPathComponent(".pi/agent").path,
                          "SHELL": "/usr/bin/false", "PI_OFFLINE": "1", "PI_TELEMETRY": "0"]
    NSWorkspace.shared.openApplication(at: url, configuration: config) { app, error in
        require(error == nil && app != nil, "open")
        launched = app
    }
    require(wait { launched != nil }, "launch timeout")
    let app = launched!
    require(app.bundleIdentifier == id && app.bundleURL?.path == url.path, "wrong bundle")
    require(wait { app.isFinishedLaunching && app.isActive && hasWindow(app.processIdentifier) }, "window")
    RunLoop.current.run(until: Date().addingTimeInterval(2))
    require(FileManager.default.fileExists(atPath: recovery.path), "disposable app storage")
    let attributes = try FileManager.default.attributesOfItem(atPath: recovery.path)
    require((attributes[.posixPermissions] as? NSNumber)?.intValue == 0o700, "private recovery directory")
    let children = Process()
    children.executableURL = URL(fileURLWithPath: "/usr/bin/pgrep")
    children.arguments = ["-P", String(app.processIdentifier), "bun"]
    let pipe = Pipe()
    children.standardOutput = pipe
    children.standardError = FileHandle.nullDevice
    do { try children.run() } catch { require(false, "controller check") }
    if !wait({ !children.isRunning }) {
        children.terminate()
        require(false, "controller check timeout")
    }
    let data = pipe.fileHandleForReading.readDataToEndOfFile()
    let pids = String(decoding: data, as: UTF8.self).split(separator: "\n").compactMap { pid_t($0) }
    require(children.terminationStatus == 0, "controller lookup")
    require(pids.count == 1 && pids[0] > 1, "single controller")
    _ = app.terminate()
    require(wait { app.isTerminated && NSRunningApplication.runningApplications(withBundleIdentifier: id).isEmpty }, "termination")
    // Observation only. Never signal a process discovered by enumeration.
    require(wait { Darwin.kill(pids[0], 0) == -1 && errno == ESRCH }, "controller exit")
    require(FileManager.default.fileExists(atPath: recovery.path), "recovery after quit")
    print("Launch Services: active window, controller and quit passed")
}
