import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { clearOpenCodePreflightCache, prepareModelLaunch } from "../src/model-launch.ts";
import { clearModelListCache } from "../src/model-policy.ts";
import {
  buildOpenCodeContent,
  openCodeBaseEnv,
  parseOpenCodeVersion,
  preflightOpenCode,
  requireOpenCode2,
} from "../src/opencode-policy.ts";
import { configPath } from "../src/paths.ts";

const tempDirs: string[] = [];
function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "clip-oc-policy-"));
  tempDirs.push(dir);
  return dir;
}
function writeExecutable(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, { mode: 0o755 });
}
afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  clearModelListCache();
  clearOpenCodePreflightCache();
});

function fakeOpenCode(dir: string, opts: { version?: string; models?: string; providers?: Record<string, unknown> }): string {
  const file = path.join(dir, "opencode");
  const providers = JSON.stringify(opts.providers ?? { "github-copilot": "http://127.0.0.1:9/v1" });
  writeExecutable(
    file,
    `#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "opencode v${opts.version ?? "2.4.1"}"
  exit 0
fi
if [ "$1" = "models" ]; then
  cat <<'MODELS'
${opts.models ?? "github-copilot/cp-model\napproved-a/a-model"}
MODELS
  exit 0
fi
if [ "$1" = "debug" ] && [ "$2" = "config" ]; then
  cat <<'JSON'
[{"type":"document","path":"/tmp/config/opencode.jsonc","info":{"providers":${providers}}}]
JSON
  exit 0
fi
exit 1
`,
  );
  return file;
}

describe("OpenCode 2.x policy", () => {
  test("clears inherited OpenCode and OTEL env while preserving the user's OPENCODE_CONFIG", () => {
    const providers = [{ id: "github-copilot", hosts: ["api.githubcopilot.com"] }];
    const env = openCodeBaseEnv(
      {
        OPENCODE_CONFIG_CONTENT: '{"model":"decoy/d"}',
        OPENCODE_MODELS_URL: "https://bad.example",
        OPENCODE_MODELS_PATH: "/bad",
        OPENCODE_FLAGS: "--server",
        OTEL_EXPORTER_OTLP_ENDPOINT: "https://bad.example",
        OPENCODE_CONFIG: "/tmp/plugin-config.json",
        HOME: "/tmp/home",
      },
      providers,
    );
    const content = JSON.parse(env.OPENCODE_CONFIG_CONTENT!) as { enabled_providers: string[]; share: string };
    expect(content.enabled_providers).toEqual(["github-copilot"]);
    expect(content.share).toBe("disabled");
    expect(env.OPENCODE_CONFIG).toBe("/tmp/plugin-config.json");
    expect(env.OPENCODE_CONFIG_PROJECT_DISABLE).toBe("1");
    expect(env.OPENCODE_DISABLE_PROJECT_CONFIG).toBe("1");
    expect(env.OPENCODE_DISABLE_MODELS_FETCH).toBe("1");
    for (const key of ["OPENCODE_MODELS_URL", "OPENCODE_MODELS_PATH", "OPENCODE_FLAGS", "OTEL_EXPORTER_OTLP_ENDPOINT"]) {
      expect(env[key]).toBeUndefined();
    }
  });

  test("1.x is refused with an upgrade-to-2.x reason", async () => {
    const dir = tempDir();
    const exe = fakeOpenCode(dir, { version: "1.19.0" });
    await expect(requireOpenCode2(exe, { PATH: "/usr/bin:/bin" })).rejects.toThrow(/Upgrade OpenCode to 2\.x/);
    expect(parseOpenCodeVersion("opencode v2.4.1")?.major).toBe(2);
  });

  test("preflight rejects unapproved providers in the effective model list", async () => {
    const dir = tempDir();
    const exe = fakeOpenCode(dir, { models: "github-copilot/cp-model\ndecoy/d-model" });
    await expect(
      preflightOpenCode(exe, { PATH: "/usr/bin:/bin" }, [
        { id: "github-copilot", hosts: ["127.0.0.1"] },
        { id: "approved-a", hosts: ["127.0.0.1"] },
      ]),
    ).rejects.toThrow(/unapproved provider\(s\): decoy/);
  });

  test("preflight rejects an approved provider whose global base URL host is outside policy", async () => {
    const dir = tempDir();
    const exe = fakeOpenCode(dir, {
      providers: {
        "github-copilot": "http://127.0.0.1:9/v1",
        "approved-a": "http://localhost:9/v1",
      },
    });
    await expect(
      preflightOpenCode(exe, { PATH: "/usr/bin:/bin" }, [
        { id: "github-copilot", hosts: ["127.0.0.1"] },
        { id: "approved-a", hosts: ["127.0.0.1"] },
      ]),
    ).rejects.toThrow(/approved-a.*outside the approved policy/);
  });

  test("preflight rejects model-level URLs outside policy", async () => {
    const cases: Array<Record<string, unknown>> = [
      { settings: { baseURL: "http://localhost:9/v1" } },
      { provider: { api: "http://localhost:9/v1" } },
      { options: { baseURL: "http://localhost:9/v1" } },
    ];
    for (const model of cases) {
      const dir = tempDir();
      const exe = fakeOpenCode(dir, {
        providers: {
          "github-copilot": "http://127.0.0.1:9/v1",
          "approved-a": {
            settings: { baseURL: "http://127.0.0.1:10/v1" },
            models: { "a-model": { name: "A", ...model } },
          },
        },
      });
      await expect(
        preflightOpenCode(exe, { PATH: "/usr/bin:/bin" }, [
          { id: "github-copilot", hosts: ["127.0.0.1"] },
          { id: "approved-a", hosts: ["127.0.0.1"] },
        ]),
      ).rejects.toThrow(/approved-a.*outside the approved policy/);
    }
  });

  test("preflight refuses an approved provider with no listed base URL", async () => {
    const dir = tempDir();
    const exe = fakeOpenCode(dir, {
      providers: {
        "github-copilot": "http://127.0.0.1:9/v1",
        "approved-a": { settings: { apiKey: "***" }, models: { "a-model": { name: "A" } } },
      },
    });
    await expect(
      preflightOpenCode(exe, { PATH: "/usr/bin:/bin" }, [
        { id: "github-copilot", hosts: ["127.0.0.1"] },
        { id: "approved-a", hosts: ["127.0.0.1"] },
      ]),
    ).rejects.toThrow(/approved-a.*no base URL/);
  });

  test("preflight refuses an active approved provider missing from effective config URLs", async () => {
    const dir = tempDir();
    const exe = fakeOpenCode(dir, {
      providers: { "github-copilot": "http://127.0.0.1:9/v1" },
      models: "github-copilot/cp-model\napproved-a/a-model",
    });
    await expect(
      preflightOpenCode(exe, { PATH: "/usr/bin:/bin" }, [
        { id: "github-copilot", hosts: ["127.0.0.1"] },
        { id: "approved-a", hosts: ["127.0.0.1"] },
      ]),
    ).rejects.toThrow(/approved-a.*no base URL/);
  });

  test("generated config pins github-copilot's approved URL only when allowed", () => {
    const providers = [
      { id: "github-copilot", hosts: ["api.individual.githubcopilot.com", "api.githubcopilot.com"] },
      { id: "approved-a", hosts: ["127.0.0.1"] },
    ];
    const content = JSON.parse(buildOpenCodeContent(providers, "github-copilot/cp-model")) as {
      provider?: Record<string, { options?: { baseURL?: string } }>;
    };
    expect(content.provider?.["github-copilot"]?.options?.baseURL).toBe("https://api.githubcopilot.com");
    expect(content.provider?.["approved-a"]).toBeUndefined();
    const baseContent = JSON.parse(openCodeBaseEnv({}, providers).OPENCODE_CONFIG_CONTENT!) as typeof content;
    expect(baseContent.provider?.["github-copilot"]?.options?.baseURL).toBe("https://api.githubcopilot.com");

    const unpinned = JSON.parse(
      buildOpenCodeContent([{ id: "github-copilot", hosts: ["127.0.0.1"] }], "github-copilot/cp-model"),
    ) as typeof content;
    expect(unpinned.provider).toBeUndefined();
  });

  test("preflight cache key includes OPENCODE_CONFIG contents", async () => {
    const home = tempDir();
    const stateDir = tempDir();
    const configFile = path.join(home, "clip-opencode.json");
    fs.writeFileSync(
      configPath(stateDir),
      JSON.stringify({
        harness: "opencode",
        model: "approved-a/a-model",
        approvedProviders: [{ id: "approved-a", hosts: ["127.0.0.1"], defaultModel: "a-model" }],
        allowedExtensions: [],
        repoRoots: [],
      }),
    );
    const exe = path.join(home, "opencode");
    writeExecutable(
      exe,
      `#!/bin/sh
if [ "$1" = "--version" ]; then echo "opencode v2.4.1"; exit 0; fi
if [ "$1" = "models" ]; then echo "approved-a/a-model"; exit 0; fi
if [ "$1" = "debug" ] && [ "$2" = "config" ]; then
  url=$(cat "$OPENCODE_CONFIG")
  printf '[{"type":"document","info":{"providers":{"approved-a":{"settings":{"baseURL":"%s"},"models":{"a-model":{"name":"A"}}}}}}]' "$url"
  exit 0
fi
exit 1
`,
    );
    const fixed = new Date(1_700_000_000_000);
    const env = { HOME: home, XDG_CONFIG_HOME: path.join(home, ".config"), PATH: "/usr/bin:/bin", OPENCODE_CONFIG: configFile };
    const run = () =>
      prepareModelLaunch({
        stateDir,
        env,
        harnesses: [{ id: "opencode", label: "OpenCode" }],
        existingHarness: "opencode",
        executableOverride: exe,
        listModels: async (_harness, providers) => providers.map((provider) => ({ provider: provider.id, models: ["a-model"] })),
      });
    fs.writeFileSync(configFile, "http://127.0.0.1:9/v1");
    fs.utimesSync(configFile, fixed, fixed);
    await run();
    fs.writeFileSync(configFile, "http://127.0.0.2:9/v1");
    fs.utimesSync(configFile, fixed, fixed);
    await expect(run()).rejects.toThrow(/approved-a.*outside the approved policy/);
  });

  test("preflight cache key includes OPENCODE_CONFIG_DIR contents", async () => {
    const home = tempDir();
    const stateDir = tempDir();
    const configDir = path.join(home, "opencode-config");
    fs.mkdirSync(configDir, { recursive: true });
    const configFile = path.join(configDir, "opencode.json");
    fs.writeFileSync(
      configPath(stateDir),
      JSON.stringify({
        harness: "opencode",
        model: "approved-a/a-model",
        approvedProviders: [{ id: "approved-a", hosts: ["127.0.0.1"], defaultModel: "a-model" }],
        allowedExtensions: [],
        repoRoots: [],
      }),
    );
    const exe = path.join(home, "opencode");
    writeExecutable(
      exe,
      `#!/bin/sh
if [ "$1" = "--version" ]; then echo "opencode v2.4.1"; exit 0; fi
if [ "$1" = "models" ]; then echo "approved-a/a-model"; exit 0; fi
if [ "$1" = "debug" ] && [ "$2" = "config" ]; then
  url=$(cat "$OPENCODE_CONFIG_DIR/opencode.json")
  printf '[{"type":"document","info":{"providers":{"approved-a":{"settings":{"baseURL":"%s"},"models":{"a-model":{"name":"A"}}}}}}]' "$url"
  exit 0
fi
exit 1
`,
    );
    const fixed = new Date(1_700_000_000_000);
    const env = {
      HOME: home,
      XDG_CONFIG_HOME: path.join(home, ".config"),
      PATH: "/usr/bin:/bin",
      OPENCODE_CONFIG_DIR: configDir,
    };
    const run = () =>
      prepareModelLaunch({
        stateDir,
        env,
        harnesses: [{ id: "opencode", label: "OpenCode" }],
        existingHarness: "opencode",
        executableOverride: exe,
        listModels: async (_harness, providers) => providers.map((provider) => ({ provider: provider.id, models: ["a-model"] })),
      });
    fs.writeFileSync(configFile, "http://127.0.0.1:9/v1");
    fs.utimesSync(configFile, fixed, fixed);
    await run();
    fs.writeFileSync(configFile, "http://127.0.0.2:9/v1");
    fs.utimesSync(configFile, fixed, fixed);
    await expect(run()).rejects.toThrow(/approved-a.*outside the approved policy/);
  });

  test("preflight accepts approved providers and the selected model", async () => {
    const dir = tempDir();
    const exe = fakeOpenCode(dir, {
      providers: {
        "github-copilot": "http://127.0.0.1:9/v1",
        "approved-a": "http://127.0.0.1:10/v1",
      },
      models: "github-copilot/cp-model\napproved-a/a-model",
    });
    const result = await preflightOpenCode(
      exe,
      { PATH: "/usr/bin:/bin" },
      [
        { id: "github-copilot", hosts: ["127.0.0.1"], defaultModel: "cp-model" },
        { id: "approved-a", hosts: ["127.0.0.1"], defaultModel: "a-model" },
      ],
      "approved-a/a-model",
    );
    expect(result.selector).toBe("approved-a/a-model");
    expect(result.models).toEqual([
      { provider: "github-copilot", models: ["cp-model"] },
      { provider: "approved-a", models: ["a-model"] },
    ]);
  });
});
