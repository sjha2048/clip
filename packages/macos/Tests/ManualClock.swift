// Time that moves only when a test says so.
import Foundation
import Synchronization

/// Lets everything that can run now do so: tasks on the main actor, and the short trips off it.
/// The yields are what order main actor work; the sleeps let a hop to another thread come back.
@MainActor
func settle() async {
    for _ in 0..<4 {
        for _ in 0..<25 { await Task.yield() }
        try? await Task.sleep(for: .milliseconds(1))
    }
}

final class ManualClock: Clock, Sendable {
    struct Instant: InstantProtocol {
        var offset: Duration

        func advanced(by duration: Duration) -> Instant { Instant(offset: offset + duration) }
        func duration(to other: Instant) -> Duration { other.offset - offset }
        static func < (lhs: Instant, rhs: Instant) -> Bool { lhs.offset < rhs.offset }
    }

    private struct Sleeper {
        let deadline: Instant
        let continuation: CheckedContinuation<Void, any Error>
    }

    private struct State {
        var now = Instant(offset: .zero)
        var sleepers: [UUID: Sleeper] = [:]
        /// Cancelled before their continuation existed.
        var cancelled: Set<UUID> = []
    }

    private let state = Mutex(State())

    var now: Instant { state.withLock { $0.now } }
    var minimumResolution: Duration { .zero }
    /// How many timers are still waiting.
    var sleeperCount: Int { state.withLock { $0.sleepers.count } }

    func sleep(until deadline: Instant, tolerance: Duration?) async throws {
        let id = UUID()
        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, any Error>) in
                let now: Result<Void, any Error>? = state.withLock { state in
                    if state.cancelled.remove(id) != nil { return .failure(CancellationError()) }
                    if deadline <= state.now { return .success(()) }
                    state.sleepers[id] = Sleeper(deadline: deadline, continuation: continuation)
                    return nil
                }
                if let now { continuation.resume(with: now) }
            }
        } onCancel: {
            let sleeper = state.withLock { state -> Sleeper? in
                if let sleeper = state.sleepers.removeValue(forKey: id) { return sleeper }
                state.cancelled.insert(id)
                return nil
            }
            sleeper?.continuation.resume(throwing: CancellationError())
        }
    }

    /// Moves time on, waking timers one deadline at a time and letting what they started run.
    @MainActor
    func advance(by duration: Duration) async {
        await settle()
        let target = now.advanced(by: duration)
        while true {
            let due = state.withLock { state -> Sleeper? in
                let next = state.sleepers.min { $0.value.deadline < $1.value.deadline }
                guard let next, next.value.deadline <= target else { return nil }
                state.sleepers[next.key] = nil
                state.now = next.value.deadline
                return next.value
            }
            guard let due else { break }
            due.continuation.resume()
            await settle()
        }
        state.withLock { $0.now = target }
        await settle()
    }
}
