import Foundation
import XCTest
@testable import Switchyard

final class ReliabilityTests: XCTestCase {
    private func decode<T: Decodable>(_ json: String) throws -> T {
        try JSONDecoder().decode(T.self, from: Data(json.utf8))
    }

    private func record(_ key: String, pid: Int32) -> HiddenRecord {
        HiddenRecord(key: key, pid: pid, bundleId: "b", title: "t", frame: Rect(x: 0, y: 0, width: 10, height: 10))
    }

    // MARK: show

    func test_show_command_carries_the_windows_to_hide_and_the_focus_flag() throws {
        let c: AppCommand = try decode(#"{"seq":3,"type":"show","contextId":"c","windowKeys":["a"],"hideKeys":["b"],"focus":false}"#)
        XCTAssertEqual(c.hideKeys ?? [], ["b"])
        XCTAssertFalse(c.focus)
        let plain: AppCommand = try decode(#"{"seq":4,"type":"show","contextId":"c","windowKeys":[],"hideKeys":[]}"#)
        XCTAssertTrue(plain.focus)
    }

    func test_show_without_a_hide_list_is_refused_instead_of_hiding_every_window() throws {
        let c: AppCommand = try decode(#"{"seq":3,"type":"show","contextId":"c","windowKeys":["a"]}"#)
        var refused = false
        do { _ = try ShowPlan.sets(for: c) } catch { refused = true }
        XCTAssertTrue(refused)
    }

    func test_show_hides_only_listed_windows_and_never_a_shown_one() throws {
        let c: AppCommand = try decode(#"{"seq":3,"type":"show","contextId":"c","windowKeys":["a","both"],"hideKeys":["b","both"]}"#)
        let sets = try ShowPlan.sets(for: c)
        XCTAssertTrue(ShowPlan.hides("b", sets))
        XCTAssertFalse(ShowPlan.hides("a", sets))
        XCTAssertFalse(ShowPlan.hides("both", sets))
        XCTAssertFalse(ShowPlan.hides("unsorted", sets))
    }

    // MARK: hidden windows

    func test_a_hidden_window_on_another_desktop_is_remembered_while_its_app_runs() {
        let hidden = ["here": record("here", pid: 1), "otherSpace": record("otherSpace", pid: 2), "quitApp": record("quitApp", pid: 3)]
        let kept = HiddenRecords.surviving(hidden, listed: ["here"], runningPids: [1, 2])
        XCTAssertEqual(Set(kept.keys), ["here", "otherSpace"])
    }

    func test_a_stranded_window_is_matched_by_its_key_even_after_it_retitled_itself() {
        let records = [record("b|w1.7", pid: 1), record("b|w1.9", pid: 1)]
        XCTAssertEqual(HiddenRecords.index(for: "b|w1.9", pid: 1, title: "a new title", in: records), 1)
        XCTAssertEqual(HiddenRecords.index(for: "b|w1.50", pid: 1, title: "t", in: records), 0, "title is the fallback")
        XCTAssertNil(HiddenRecords.index(for: "b|w2.1", pid: 2, title: "other", in: records))
    }

    func test_a_saved_window_not_found_at_launch_is_kept_while_its_app_runs() {
        let records = [record("otherDesktop", pid: 2), record("quitApp", pid: 3)]
        XCTAssertEqual(HiddenRecords.unrecovered(records, runningPids: [1, 2]).map(\.key), ["otherDesktop"])
    }

    func test_a_slow_app_still_updates_its_window_list_unless_it_answered_nothing() {
        XCTAssertTrue(SlowApps.storesListing(count: 12, slow: true))
        XCTAssertFalse(SlowApps.storesListing(count: 0, slow: true), "a timeout must not erase the last list")
        XCTAssertTrue(SlowApps.storesListing(count: 0, slow: false), "an app that answers in time with no windows has none")
    }

    func test_a_tidy_skipped_on_arrival_is_still_owed() {
        XCTAssertTrue(Tidier.staysPending(TidyOutcome(skipped: "skipped, a mouse button is held")))
        XCTAssertFalse(Tidier.staysPending(TidyOutcome(laidOut: 3)))
    }

    func test_a_tab_pulled_from_a_window_with_a_twin_title_counts_as_moved() {
        XCTAssertTrue(TerminalTabs.pulledOut(barsBefore: 1, barsAfter: 1, sourceBefore: 3, sourceAfter: 2))
        XCTAssertTrue(TerminalTabs.pulledOut(barsBefore: 2, barsAfter: 1, sourceBefore: 2, sourceAfter: 0))
        XCTAssertFalse(TerminalTabs.pulledOut(barsBefore: 1, barsAfter: 1, sourceBefore: 3, sourceAfter: 3))
    }

    // MARK: browsers

    func test_a_failing_browser_is_asked_less_and_less_often() {
        XCTAssertEqual(BrowserBackoff.delay(afterFailures: 0), 0)
        XCTAssertEqual(BrowserBackoff.delay(afterFailures: 1), 15)
        XCTAssertEqual(BrowserBackoff.delay(afterFailures: 2), 30)
        XCTAssertEqual(BrowserBackoff.delay(afterFailures: 3), 60)
        XCTAssertEqual(BrowserBackoff.delay(afterFailures: 40), 300)
    }

    // MARK: menu

    func test_access_code_response_decodes() throws {
        let r: AccessCodeResponse = try decode(#"{"accessCode":"123456"}"#)
        XCTAssertEqual(r.accessCode, "123456")
    }

    func test_menu_says_what_is_wrong_and_what_to_do() {
        XCTAssertEqual(MenuStatus.lines(serverProblem: "Server not reachable", trusted: true, contextCount: 0),
                       ["Server not reachable", "Start it with: switchyard install-service"])
        XCTAssertEqual(MenuStatus.lines(serverProblem: nil, trusted: false, contextCount: 2),
                       ["Windows can't be moved yet", "Allow Switchyard under Privacy & Security › Accessibility"])
        XCTAssertEqual(MenuStatus.lines(serverProblem: nil, trusted: true, contextCount: 0),
                       ["No contexts yet", "Choose New context in the dashboard or start Claude Code in a project folder."])
        XCTAssertEqual(MenuStatus.lines(serverProblem: nil, trusted: true, contextCount: 3), [])
    }
}
