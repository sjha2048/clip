// The whole test harness: named async tests, `check`, a failure count and the exit code.
import Foundation
import Synchronization

enum TestRun {
    /// Only tests whose name contains this run. Set from the command line.
    static let filter = CommandLine.arguments.dropFirst().first
    static let failures = Mutex(0)
    static let ran = Mutex(0)

    /// Says what happened and gives the exit code. A filter that matched nothing is a failure too.
    static func finish() -> Int32 {
        let ran = ran.withLock { $0 }
        let failures = failures.withLock { $0 }
        print("\(ran) tests, \(failures) failures")
        return failures == 0 && ran > 0 ? 0 : 1
    }
}

/// Records a failure and goes on, so one run shows everything that is wrong.
func check(
    _ condition: Bool, _ message: @autoclosure () -> String = "check failed", file: String = #fileID,
    line: Int = #line
) {
    guard !condition else { return }
    TestRun.failures.withLock { $0 += 1 }
    print("  FAIL \(file):\(line): \(message())")
}

/// One named test. A test that never returns ends the run instead of hanging it.
@MainActor
func test(_ name: String, _ body: @MainActor () async throws -> Void) async {
    if let filter = TestRun.filter, !name.contains(filter) { return }
    TestRun.ran.withLock { $0 += 1 }
    let watchdog = DispatchWorkItem {
        print("  FAIL \(name): did not return within 30 s")
        exit(1)
    }
    DispatchQueue.global().asyncAfter(deadline: .now() + 30, execute: watchdog)
    defer { watchdog.cancel() }
    let before = TestRun.failures.withLock { $0 }
    do {
        try await body()
    } catch {
        check(false, "threw \(error)")
    }
    print(TestRun.failures.withLock { $0 } == before ? "ok   \(name)" : "FAIL \(name)")
}
