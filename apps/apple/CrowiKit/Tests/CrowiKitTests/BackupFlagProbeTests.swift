import Foundation
import SwiftData
import XCTest

@testable import CrowiKit

@Model private final class ProbeRecord {
    var value: Int
    init(value: Int) { self.value = value }
}

final class BackupFlagProbeTests: XCTestCase {
    private let root = FileManager.default.temporaryDirectory.appendingPathComponent("probe-\(UUID().uuidString)", isDirectory: true)

    override func tearDown() { try? FileManager.default.removeItem(at: root) }

    private func onDisk(_ path: String) -> Bool { getxattr(path, "com.apple.metadata:com_apple_backup_excludeItem", nil, 0, 0, 0) > 0 }

    private func set(_ value: Bool, _ path: String) {
        var url = URL(fileURLWithPath: path, isDirectory: true)
        var values = URLResourceValues()
        values.isExcludedFromBackup = value
        do { try url.setResourceValues(values) } catch { print("PROBE threw \(error)") }
    }

    private func measure(_ label: String, count: Int, _ body: (Int) throws -> String) rethrows {
        var missing = 0, appearedLater = 0, secondSetWorked = 0
        for index in 0..<count {
            let path = try body(index)
            if onDisk(path) { continue }
            missing += 1
            usleep(50_000)
            if onDisk(path) { appearedLater += 1; continue }
            set(true, path)
            if onDisk(path) { secondSetWorked += 1 }
        }
        print("PROBE \(label) n=\(count) missing=\(missing) appearedLater=\(appearedLater) secondSetWorked=\(secondSetWorked)")
    }

    private func directory(_ name: String) throws -> String {
        let url = root.appendingPathComponent(name, isDirectory: true)
        try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        return url.path
    }

    func testProbe() throws {
        try measure("plain-first-set", count: 2000) { let p = try directory("a\($0)"); set(true, p); return p }
        try measure("plain-set-again", count: 2000) { let p = try directory("b\($0)"); set(true, p); set(true, p); return p }
        try measure("plain-reset-then-set", count: 2000) { let p = try directory("c\($0)"); set(true, p); set(false, p); set(true, p); return p }
        var kept: [ModelContainer] = []
        func open(_ id: String) throws -> String {
            kept.append(try WorkspaceModelContainerFactory.makeContainer(workspaceId: id, models: [ProbeRecord.self], schemaVersion: 1, baseDirectory: root))
            return WorkspaceModelContainerFactory.storeDirectory(workspaceId: id, baseDirectory: root).path
        }
        try measure("app-open-store", count: 200) { try open("d\($0)") }
        kept = []
        try measure("app-open-then-reapply", count: 200) { let p = try open("e\($0)"); WorkspaceModelContainerFactory.applyRestStateProtections(directory: URL(fileURLWithPath: p), confidential: true); return p }
        kept = []
        try measure("store-reset-then-reapply", count: 200) { let p = try open("f\($0)"); set(false, p); WorkspaceModelContainerFactory.applyRestStateProtections(directory: URL(fileURLWithPath: p), confidential: true); return p }
    }
}
