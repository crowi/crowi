import Foundation

/// Text of a page that may never have reached the server, one file per page, kept until its owner copies or discards it.
/// It lives outside the workspace's cache directory because clearing the cache must not lose what can't be fetched again.
public enum CollabUnsentTextStore {
    /// An empty text writes nothing and leaves an earlier draft alone: only `remove` deletes.
    @discardableResult
    public static func save(
        _ text: String,
        workspaceId: String,
        pageId: String,
        confidential: Bool,
        baseDirectory: URL = WorkspaceModelContainerFactory.defaultBaseDirectory(),
        fileManager: FileManager = .default
    ) -> Bool {
        guard !text.isEmpty else { return false }
        let directory = WorkspaceModelContainerFactory.unsentTextDirectory(workspaceId: workspaceId, baseDirectory: baseDirectory)
        let file = file(in: directory, pageId: pageId)
        do {
            try fileManager.createDirectory(at: directory, withIntermediateDirectories: true)
            // Before the write, so the new file is created under the directory's protection.
            WorkspaceModelContainerFactory.applyRestStateProtections(directory: directory, confidential: confidential)
            try Data(text.utf8).write(to: file, options: .atomic)
        } catch {
            return false
        }
        WorkspaceModelContainerFactory.applyRestStateProtections(directory: file, confidential: confidential)
        return true
    }

    public static func load(
        workspaceId: String,
        pageId: String,
        baseDirectory: URL = WorkspaceModelContainerFactory.defaultBaseDirectory(),
        fileManager: FileManager = .default
    ) -> String? {
        let directory = WorkspaceModelContainerFactory.unsentTextDirectory(workspaceId: workspaceId, baseDirectory: baseDirectory)
        guard let data = fileManager.contents(atPath: file(in: directory, pageId: pageId).path), !data.isEmpty else { return nil }
        return String(data: data, encoding: .utf8)
    }

    public static func remove(
        workspaceId: String,
        pageId: String,
        baseDirectory: URL = WorkspaceModelContainerFactory.defaultBaseDirectory(),
        fileManager: FileManager = .default
    ) {
        let directory = WorkspaceModelContainerFactory.unsentTextDirectory(workspaceId: workspaceId, baseDirectory: baseDirectory)
        try? fileManager.removeItem(at: file(in: directory, pageId: pageId))
    }

    private static func file(in directory: URL, pageId: String) -> URL {
        directory.appendingPathComponent("\(pageId).txt")
    }
}
