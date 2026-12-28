import fs from "node:fs";
import type { HarnessLaunchOverrides } from "../../src/model-launch.ts";

/** config.json keys that approve the one model a stand-in harness is launched with. */
export const APPROVED_MODEL = {
  model: "approved-a/a-model",
  approvedProviders: [{ id: "approved-a", hosts: ["127.0.0.1"], defaultModel: "a-model" }],
};

/** An executable that ignores the flags Clip passes a harness and runs `body`. */
export function writeStandIn(file: string, body = "exec /bin/sh -i"): string {
  fs.writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return file;
}

/** Restricted-launch overrides that run `script` in place of an installed harness. */
export function standInLaunch(script: string, ids: string[] = ["pi"]): HarnessLaunchOverrides {
  return {
    harnesses: ids.map((id) => ({ id, label: id })),
    executableOverride: script,
    listModels: async (_harness, providers) => providers.map((p) => ({ provider: p.id, models: [p.defaultModel!] })),
    verifyGuardOverride: async () => ({ ok: true }),
  };
}
