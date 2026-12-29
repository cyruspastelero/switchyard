import Foundation
import XCTest
@testable import Switchyard

final class OrganizationTests: XCTestCase {
    private let title = String(repeating: "🙂", count: 850)
    private let longURL = "https://example.com/" + String(repeating: "a", count: 4100)

    private func window(url: String, tabs: [String]? = nil) -> WindowSnapshot {
        let tab = BrowserTab(id: "t1", url: url, title: title)
        let block = BrowserBlock(windowId: "w1", name: title, tabs: [tab], activeTitle: title)
        return WindowSnapshot(key: "k", app: "Chrome", bundleId: "com.google.Chrome", pid: 1,
                              title: title, document: longURL, browser: block, tabTitles: tabs)
    }

    func test_long_titles_fit_the_wire_limits_even_with_surrogate_pairs() throws {
        let w = window(url: "https://example.com")
        XCTAssertTrue(w.title.utf16.count <= 1024)
        XCTAssertFalse(w.title.contains("�"))
        XCTAssertNil(w.document)
        let b = try XCTUnwrap(w.browser)
        XCTAssertTrue((b.name?.utf16.count ?? 0) <= 1024)
        XCTAssertTrue((b.activeTitle?.utf16.count ?? 0) <= 1024)
        XCTAssertTrue(b.tabs[0].title.utf16.count <= 1024)
    }

    func test_an_oversize_url_does_not_turn_into_a_partial_list_that_can_be_parked() {
        let w = window(url: longURL)
        XCTAssertNil(w.browser)
        XCTAssertEqual(SnapshotBody(windows: [w]).windows.count, 1)
    }

    func test_a_terminal_never_sends_partial_titles_that_could_split_the_wrong_tab() {
        XCTAssertNil(window(url: "about:blank", tabs: ["a", title]).tabTitles)
        XCTAssertNil(window(url: "about:blank", tabs: Array(repeating: "x", count: 201)).tabTitles)
        XCTAssertEqual(window(url: "about:blank", tabs: ["a", "b"]).tabTitles, ["a", "b"])
    }

    func test_long_fallback_keys_stay_distinct_and_fit_the_server_limit() {
        let key = WindowKeys.make(bundleId: "b", pid: 1, windowNumber: nil, title: title, document: "/a", taken: [])
        let other = WindowKeys.make(bundleId: "b", pid: 1, windowNumber: nil, title: title, document: "/b", taken: [])
        XCTAssertTrue(key.utf16.count <= 512)
        XCTAssertNotEqual(key, other)
        XCTAssertFalse(key.contains(title))
    }

    func test_repeated_window_numbers_cannot_make_the_whole_snapshot_invalid() {
        let key = WindowKeys.make(bundleId: "b", pid: 1, windowNumber: 1, title: "first", document: nil, taken: [])
        let other = WindowKeys.make(bundleId: "b", pid: 1, windowNumber: 1, title: "second", document: nil, taken: [key])
        XCTAssertNotEqual(key, other)
    }

    func test_the_switcher_searches_actual_desktop_numbers_and_skips_parked_projects() {
        let a = ContextDTO(id: "a", name: "News", key: nil, color: nil, status: "idle", desktop: 12)
        let b = ContextDTO(id: "b", name: "Old", key: 1, color: nil, status: "parked", windows: [WindowRef(key: "closed")], desktop: 1)
        XCTAssertEqual(ContextFilter.filter([b, a], query: "12").map(\.id), ["a"])
        XCTAssertEqual(MenuPanelLogic.visibleRows([b, a], query: "").map(\.id), ["a"])
        XCTAssertEqual(TidyTargets.keys(contexts: [b, a], desktop: 1, activeContextId: "b"), [])
    }

    func test_carry_errors_fit_in_one_ack_and_do_not_expose_window_titles() throws {
        let failed = Array(repeating: (key: "b|private title|document", reason: "no grab point"), count: 100)
        let message = try XCTUnwrap(CarryReport.summary(moved: 0, failed: failed, leftOver: 0))
        XCTAssertTrue(message.utf16.count <= 1024)
        XCTAssertFalse(message.contains("private title"))
        XCTAssertTrue(message.contains("no grab point"))
    }

    func test_closing_requires_the_exact_list_of_urls_that_was_saved() {
        let expected = ["https://example.com/a", "https://example.com/b"]
        XCTAssertTrue(BrowserURL.canClose(expected: expected, current: expected))
        XCTAssertFalse(BrowserURL.canClose(expected: expected, current: expected + [expected[0]]))
        XCTAssertFalse(BrowserURL.canClose(expected: expected, current: [expected[0]]))
        XCTAssertFalse(BrowserURL.canClose(expected: [], current: []))
        XCTAssertFalse(BrowserURL.canClose(expected: ["javascript:alert(1)"], current: ["javascript:alert(1)"]))
        XCTAssertFalse(BrowserURL.canClose(expected: expected, current: nil))
        XCTAssertFalse(BrowserURL.canClose(expected: [expected[0]], current: [expected[1]]))
    }

    func test_a_failed_restore_keeps_the_record_until_a_later_attempt_succeeds() {
        let saved = HiddenRecord(key: "k", pid: 1, bundleId: "b", title: "t", frame: Rect(x: 1, y: 2, width: 30, height: 40))
        XCTAssertEqual(HiddenRecords.afterRestore(saved, moved: false), saved)
        XCTAssertNil(HiddenRecords.afterRestore(saved, moved: true))
    }

    func test_menu_total_includes_moves_to_the_shared_desktop() throws {
        let data = Data(#"{"contexts":[],"desktopMode":"desktops","toSort":1,"unsortedToMove":2}"#.utf8)
        let response = try JSONDecoder().decode(ContextsResponse.self, from: data)
        XCTAssertEqual(response.sortCount, 3)
    }

    func test_invalid_or_excessive_windows_do_not_make_the_whole_report_invalid() {
        let many = (0...501).map { index in
            WindowSnapshot(key: "w-\(index)", app: "App", bundleId: "b", pid: 1, title: "t", document: nil, browser: nil)
        }
        let report = SnapshotBody(windows: [many[0]] + many)
        XCTAssertEqual(report.windows.count, 500)
        XCTAssertEqual(Set(report.windows.map(\.key)).count, 500)
    }
}
