import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ServerMessage } from "@clip/shared";
import { configPath } from "../src/paths.ts";
import { SessionManager, type ClientSink } from "../src/sessions.ts";

let stateDir: string;

beforeEach(() => {
  stateDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "clip-sessions-")));
});

afterEach(() => {
  fs.rmSync(stateDir, { recursive: true, force: true });
});

/** What one client of the side panel was sent. */
class Client {
  private readonly messages: ServerMessage[] = [];

  readonly sink: ClientSink = (msg) => {
    this.messages.push(msg);
  };

  attached(): boolean[] {
    return this.messages.flatMap((msg) => (msg.type === "attached" ? [msg.reattached] : []));
  }
}

describe("SessionManager attach", () => {
  test("serializes concurrent attaches and can be canceled by kill", async () => {
    const startLog = path.join(stateDir, "starts.log");
    const scriptPath = path.join(stateDir, "session-harness.sh");
    fs.writeFileSync(
      scriptPath,
      [
        "#!/bin/sh",
        `printf 'START\\n' >> ${JSON.stringify(startLog)}`,
        "echo READY",
        "while IFS= read -r line; do echo \"GOT:$line\"; done",
        "",
      ].join("\n"),
      { encoding: "utf8", mode: 0o755 },
    );
    const manager = new SessionManager(
      stateDir,
      {
        id: "test-sh",
        name: "test-sh",
        label: "Test shell",
        command: "/bin/sh",
        args: [scriptPath],
      },
      { testOnlyUnrestricted: true },
    );
    const key = "gh:acme/demo-repo#77";
    const untilStarted = async () => {
      for (let i = 0; i < 200 && !fs.existsSync(startLog); i++) await Bun.sleep(20);
    };
    try {
      const first = new Client();
      const second = new Client();
      await Promise.all([
        manager.attach(first.sink, { key, cols: 80, rows: 24, cwd: stateDir }),
        manager.attach(second.sink, { key, cols: 80, rows: 24, cwd: stateDir }),
      ]);
      expect(first.attached()).toEqual([false]);
      expect(second.attached()).toEqual([true]);
      await untilStarted();
      await Bun.sleep(100);
      expect(fs.readFileSync(startLog, "utf8").trim().split("\n")).toHaveLength(1);
      expect(manager.list().filter((session) => session.key === key)).toHaveLength(1);

      const canceled = manager.attach(new Client().sink, {
        key: "gh:acme/demo-repo#78",
        cols: 80,
        rows: 24,
        cwd: stateDir,
      });
      manager.kill("gh:acme/demo-repo#78");
      await canceled;
      await Bun.sleep(100);
      expect(fs.readFileSync(startLog, "utf8").trim().split("\n")).toHaveLength(1);
      expect(manager.list().filter((session) => session.key === "gh:acme/demo-repo#78")).toHaveLength(0);
    } finally {
      await manager.shutdownAll();
    }
  });

  test("shares in-flight launches and aborts them on revoke or kill", async () => {
    const script = path.join(stateDir, "fake-harness.sh");
    fs.writeFileSync(
      script,
      '#!/bin/sh\necho READY\nwhile IFS= read -r line; do :; done\n',
      { mode: 0o755 },
    );
    fs.writeFileSync(
      configPath(stateDir),
      JSON.stringify({
        harness: "pi",
        model: "approved-a/a-model",
        approvedProviders: [{ id: "approved-a", hosts: ["127.0.0.1"], defaultModel: "a-model" }],
      }),
      "utf8",
    );
    const makeManager = (gate: Promise<void>, onGuard: () => void) =>
      new SessionManager(
        stateDir,
        undefined,
        {
          harnesses: [{ id: "pi", label: "Pi" }],
          executableOverride: script,
          listModels: async (_harness, list) =>
            list.map((p) => ({ provider: p.id, models: [p.defaultModel!] })),
          verifyGuardOverride: async () => {
            onGuard();
            await gate;
            return { ok: true, path: "/tmp/fake-guard.ts", hash: "hash" };
          },
        },
        { PATH: process.env.PATH ?? "/usr/bin:/bin" },
      );
    const managers: SessionManager[] = [];
    try {
      const gate1 = Promise.withResolvers<void>();
      const called1 = Promise.withResolvers<void>();
      let guardCalls = 0;
      const manager1 = makeManager(gate1.promise, () => {
        guardCalls += 1;
        called1.resolve();
      });
      managers.push(manager1);
      const key1 = "https://example.test/concurrent";
      const sink1: ClientSink = () => {};
      const sink2: ClientSink = () => {};
      const a1 = manager1.attach(sink1, { key: key1, cols: 80, rows: 24 });
      const a2 = manager1.attach(sink2, { key: key1, cols: 80, rows: 24 });
      await called1.promise;
      gate1.resolve();
      await Promise.all([a1, a2]);
      expect(guardCalls).toBe(1);
      expect(manager1.list().filter((s) => s.key === key1)).toHaveLength(1);

      const gate2 = Promise.withResolvers<void>();
      const called2 = Promise.withResolvers<void>();
      const manager2 = makeManager(gate2.promise, () => called2.resolve());
      managers.push(manager2);
      const key2 = "https://example.test/killed";
      const a3 = manager2.attach(() => {}, { key: key2, cols: 80, rows: 24 });
      manager2.kill(key2);
      await called2.promise;
      gate2.resolve();
      await a3;
      expect(manager2.list().some((s) => s.key === key2)).toBe(false);

      const gate3 = Promise.withResolvers<void>();
      const called3 = Promise.withResolvers<void>();
      const manager3 = makeManager(gate3.promise, () => called3.resolve());
      managers.push(manager3);
      let revoked = false;
      manager3.access = () => ({
        revoked: () => revoked,
        hidden: () => false,
      });
      const key3 = "https://example.test/revoked";
      const a4 = manager3.attach(() => {}, { key: key3, cols: 80, rows: 24 });
      await called3.promise;
      revoked = true;
      manager3.closeRevoked();
      gate3.resolve();
      await expect(a4).rejects.toThrow(/removed Clip's access/i);
      expect(manager3.list().some((s) => s.key === key3)).toBe(false);
    } finally {
      for (const manager of managers) await manager.shutdownAll();
    }
  });
});
