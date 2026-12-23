import fs from "node:fs";
import path from "node:path";
import type { Socket } from "bun";
import { canConnectUnix } from "./daemon.ts";
import { encodeNativeMessage, NativeFrameReader } from "./framing.ts";
import { ensureDir, getStateDir, IS_COMPILED, logPath, socketPath } from "./paths.ts";

const textEncoder = new TextEncoder();

function appendLog(stateDir: string, message: string): void {
  try {
    ensureDir(stateDir);
    fs.appendFileSync(logPath(stateDir), `[${new Date().toISOString()}] [host] ${message}\n`, {
      mode: 0o600,
    });
  } catch {
    // Never write diagnostics to stdout.
  }
}

export async function ensureDaemon(stateDir: string = getStateDir()): Promise<string> {
  ensureDir(stateDir);
  const sock = socketPath(stateDir);

  if (await canConnectUnix(sock, 300)) {
    return sock;
  }

  const jsDaemon = path.join(import.meta.dir, "daemon.js");
  const daemonEntryPath = fs.existsSync(jsDaemon)
    ? jsDaemon
    : path.join(import.meta.dir, "daemon.ts");
  const logFd = fs.openSync(logPath(stateDir), "a", 0o600);
  try {
    const command = IS_COMPILED ? [process.execPath] : [process.execPath, "run", daemonEntryPath];
    const child = Bun.spawn(command, {
      stdin: "ignore",
      stdout: "ignore",
      stderr: logFd,
      env: { ...process.env },
      detached: true,
    });
    child.unref();
  } finally {
    fs.closeSync(logFd);
  }

  // Longer than the daemon itself waits for one that is still stopping its agents.
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (await canConnectUnix(sock, 200)) {
      return sock;
    }
    await Bun.sleep(50);
  }

  throw new Error(`Timed out waiting for daemon socket at ${sock}`);
}

export async function runHost(stateDir: string = getStateDir()): Promise<void> {
  const sockPath = await ensureDaemon(stateDir);

  const pendingToDaemon: Uint8Array[] = [];
  let daemonSocket: Socket<undefined> | null = null;
  let shuttingDown = false;

  const flushToDaemon = () => {
    if (!daemonSocket || shuttingDown) return;
    while (pendingToDaemon.length > 0) {
      const head = pendingToDaemon[0]!;
      const written = daemonSocket.write(head);
      if (written === 0) break;
      if (written < head.byteLength) {
        pendingToDaemon[0] = head.subarray(written);
        break;
      }
      pendingToDaemon.shift();
    }
  };

  let sockBuffer = "";
  const sockDecoder = new TextDecoder("utf-8");

  const shutdown = (code: number) => {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      daemonSocket?.end();
    } catch {
      // Ignore close errors.
    }
    process.exit(code);
  };

  daemonSocket = await Bun.connect<undefined>({
    unix: sockPath,
    socket: {
      open(socket) {
        daemonSocket = socket;
        flushToDaemon();
      },
      data(_socket, chunk) {
        if (shuttingDown) return;
        sockBuffer += sockDecoder.decode(chunk, { stream: true });
        let nl = sockBuffer.indexOf("\n");
        while (nl !== -1) {
          const line = sockBuffer.slice(0, nl).trim();
          sockBuffer = sockBuffer.slice(nl + 1);
          if (line.length > 0) {
            try {
              const parsed: unknown = JSON.parse(line);
              const frame = encodeNativeMessage(parsed);
              process.stdout.write(frame);
            } catch (err) {
              appendLog(stateDir, `Failed forwarding daemon frame: ${String(err)}`);
            }
          }
          nl = sockBuffer.indexOf("\n");
        }
      },
      drain() {
        flushToDaemon();
      },
      close() {
        if (!shuttingDown) {
          appendLog(stateDir, "Daemon socket closed");
          shutdown(0);
        }
      },
      error(_socket, err) {
        appendLog(stateDir, `Daemon socket error: ${String(err)}`);
        shutdown(1);
      },
    },
  });

  const frameReader = new NativeFrameReader();

  process.stdin.on("data", (chunk: Buffer | string) => {
    if (shuttingDown) return;
    const bytes =
      typeof chunk === "string"
        ? textEncoder.encode(chunk)
        : new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    let messages: unknown[];
    try {
      messages = frameReader.push(bytes);
    } catch (err) {
      appendLog(stateDir, `Invalid native stdin frame: ${String(err)}`);
      shutdown(1);
      return;
    }
    for (const msg of messages) {
      pendingToDaemon.push(textEncoder.encode(`${JSON.stringify(msg)}\n`));
    }
    flushToDaemon();
  });

  process.stdin.on("end", () => {
    shutdown(0);
  });

  process.stdin.on("close", () => {
    shutdown(0);
  });

  process.stdin.on("error", (err) => {
    appendLog(stateDir, `stdin error: ${String(err)}`);
    shutdown(0);
  });

  process.stdin.resume();
}

if (import.meta.main) {
  const stateDir = getStateDir();
  runHost(stateDir).catch((err) => {
    appendLog(stateDir, `Fatal host error: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
    process.exit(1);
  });
}
