// Runs every suite in one process and exits 1 when anything failed.
import AppKit

let application = NSApplication.shared
application.setActivationPolicy(.prohibited)

// A real main run loop: text views group their undo steps by its turns.
Task { @MainActor in
    await runVoiceCoordinatorTests()
    await runDictationEditTests()
    await runHotKeyTests()
    await runVoiceWindowTests()
    await runAppleSpeechTests()
    exit(TestRun.finish())
}
application.run()
