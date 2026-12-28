import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadHarnessCatalog, loadRepoConfig, writeModelChoice } from "../src/config.ts";
import { configPath } from "../src/paths.ts";

const tempDirs: string[] = [];

function makeStateDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "clip-cfg-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("config.json of an earlier version", () => {
  test("loads, and keeps its keys when a model choice is saved", () => {
    const stateDir = makeStateDir();
    const old = {
      runMode: "terminal",
      harness: "opencode",
      repoRoots: ["/tmp/src"],
      repoOverrides: { "acme/web": "/tmp/web" },
      customKey: { nested: true },
    };
    fs.writeFileSync(configPath(stateDir), JSON.stringify(old), "utf8");

    expect(loadRepoConfig(stateDir).repoRoots).toEqual(["/tmp/src"]);
    expect(loadHarnessCatalog(stateDir, { PATH: "/nonexistent" }).defaultHarness).toBe("opencode");

    writeModelChoice(stateDir, { harness: "pi", model: "approved-a/a-model" });
    expect(JSON.parse(fs.readFileSync(configPath(stateDir), "utf8"))).toEqual({
      ...old,
      harness: "pi",
      model: "approved-a/a-model",
    });
  });
});
