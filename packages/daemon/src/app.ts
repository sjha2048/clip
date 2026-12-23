/** Entry point of the bundled `clip-daemon` binary: daemon, native messaging host and CLI in one. */
import { main } from "./cli.ts";
import { startDaemon } from "./daemon.ts";
import { runHost } from "./host.ts";

const args = process.argv.slice(2);
if (args.length === 0) {
  const result = await startDaemon({ registerSignals: true });
  if (result.alreadyRunning) process.exit(0);
} else if (args[0] === "host") {
  await runHost();
} else {
  // The `clip` launcher passes "cli" so that running it bare prints help instead of a daemon.
  await main(args[0] === "cli" ? args.slice(1) : args);
}
