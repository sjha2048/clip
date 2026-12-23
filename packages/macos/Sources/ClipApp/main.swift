import AppKit

var benchmarkIterations: Int?
if let flag = CommandLine.arguments.firstIndex(of: "--benchmark-warm") {
    let requested = CommandLine.arguments.dropFirst(flag + 1).first.flatMap { Int($0) } ?? 30
    benchmarkIterations = requested > 0 ? requested : 30
}

var renderDirectory: String?
if let flag = CommandLine.arguments.firstIndex(of: "--render-states") {
    guard let directory = CommandLine.arguments.dropFirst(flag + 1).first else {
        FileHandle.standardError.write(Data("usage: Clip --render-states <dir>\n".utf8))
        exit(2)
    }
    renderDirectory = directory
}

let application = NSApplication.shared
if let renderDirectory {
    // No run loop, delegate, socket or visible window: fill the views and write the images.
    application.setActivationPolicy(.prohibited)
    RenderStates(directory: URL(fileURLWithPath: renderDirectory, isDirectory: true)).run()
    exit(0)
}
let appDelegate = AppDelegate(benchmarkIterations: benchmarkIterations)
application.delegate = appDelegate
application.setActivationPolicy(.accessory)
application.run()
