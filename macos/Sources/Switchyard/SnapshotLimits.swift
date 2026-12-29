import Foundation

/// Match src/contexts/dto.ts. JavaScript counts UTF-16 units, not Swift Characters.
/// Shortening a title is harmless. Never shorten URLs, IDs or the tab list that Park relies on.
enum SnapshotLimits {
    static func text(_ value: String) -> String {
        guard value.utf16.count > 1024 else { return value }
        var remaining = 1024
        return String(value.prefix { character in
            remaining -= character.utf16.count
            return remaining >= 0
        })
    }

    private static func validID(_ id: String) -> Bool {
        !id.isEmpty && id.utf16.count <= 512
    }

    static func valid(_ window: WindowSnapshot) -> Bool {
        validID(window.key) && !window.key.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty &&
            !window.app.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty &&
            !window.bundleId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty &&
            window.bundleId.utf16.count <= 1024 && window.pid >= 0
    }

    static func browser(_ block: BrowserBlock) -> BrowserBlock? {
        guard validID(block.windowId), block.tabs.count <= 2000,
              block.tabs.allSatisfy({ validID($0.id) && $0.url.utf16.count <= 4096 }) else { return nil }
        let tabs = block.tabs.map { BrowserTab(id: $0.id, url: $0.url, title: text($0.title)) }
        return BrowserBlock(windowId: block.windowId, name: block.name.map(text), tabs: tabs, activeTitle: block.activeTitle.map(text))
    }
}
