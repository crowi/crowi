import Foundation
import Testing

@testable import CrowiKit

@Suite("Collab unsent text store")
final class CollabUnsentTextStoreTests {
    private let base = FileManager.default.temporaryDirectory.appendingPathComponent("unsent-\(UUID().uuidString)")
    private let pageId = "0123456789abcdef01234567"

    deinit {
        try? FileManager.default.removeItem(at: base)
    }

    private func save(_ text: String, workspaceId: String = "w1") {
        CollabUnsentTextStore.save(text, workspaceId: workspaceId, pageId: pageId, confidential: false, baseDirectory: base)
    }

    private func load(workspaceId: String = "w1") -> String? {
        CollabUnsentTextStore.load(workspaceId: workspaceId, pageId: pageId, baseDirectory: base)
    }

    @Test func keepsOneTextPerPageUntilRemoved() {
        #expect(load() == nil)

        save("first")
        save("second\nline")
        save("")
        #expect(load() == "second\nline")

        CollabUnsentTextStore.remove(workspaceId: "w1", pageId: pageId, baseDirectory: base)
        #expect(load() == nil)
    }

    @Test func signOutDeletesOnlyThatWorkspacesDrafts() {
        save("mine")
        save("theirs", workspaceId: "w2")

        WorkspaceModelContainerFactory.deleteWorkspaceDirectory(workspaceId: "w1", baseDirectory: base)
        #expect(load() == "mine")

        WorkspaceModelContainerFactory.deleteUnsentTextDirectory(workspaceId: "w1", baseDirectory: base)
        #expect(load() == nil)
        #expect(load(workspaceId: "w2") == "theirs")
    }

    @Test func isExcludedFromBackup() throws {
        save("mine")

        let directory = WorkspaceModelContainerFactory.unsentTextDirectory(workspaceId: "w1", baseDirectory: base)
        let values = try URL(fileURLWithPath: directory.path).resourceValues(forKeys: [.isExcludedFromBackupKey])
        #expect(values.isExcludedFromBackup == true)
    }
}
