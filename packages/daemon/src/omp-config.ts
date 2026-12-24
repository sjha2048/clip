import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ApprovedProvider } from "@clip/shared";

export const OMP_KNOWN_UNMANAGED_PROVIDERS = [
  "amazon-bedrock",
  "anthropic",
  "apple",
  "azure-openai-responses",
  "baseten",
  "cerebras",
  "charm",
  "cline",
  "commandcode",
  "cursor",
  "deepseek",
  "fireworks",
  "google",
  "google-gemini-cli",
  "google-vertex",
  "groq",
  "huggingface",
  "kilo",
  "minimax",
  "mistral",
  "mimo",
  "moonshot",
  "nvidia",
  "openai",
  "openai-codex",
  "openai-compatible",
  "opencode",
  "openrouter",
  "synthetic",
  "together",
  "xai",
  "zai",
];

export function ompConfiguredProviderIds(env: Record<string, string>): string[] {
  const home = env.HOME && env.HOME.length > 0 ? env.HOME : os.homedir();
  const file = path.join(home, ".omp", "agent", "models.yml");
  let raw = "";
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch {
    return [];
  }
  const ids: string[] = [];
  let inProviders = false;
  for (const line of raw.split(/\r?\n/)) {
    if (/^providers\s*:\s*$/.test(line)) {
      inProviders = true;
      continue;
    }
    if (!inProviders) continue;
    if (/^\S/.test(line) && !line.trim().startsWith("#")) break;
    const match = /^  (["']?)([A-Za-z0-9._-]+)\1\s*:/.exec(line);
    if (match) ids.push(match[2]!);
  }
  return ids;
}

export function ompDisabledProviders(
  providers: readonly ApprovedProvider[],
  env: Record<string, string>,
): string[] {
  const approved = new Set(providers.map((provider) => provider.id));
  return [...new Set([...OMP_KNOWN_UNMANAGED_PROVIDERS, ...ompConfiguredProviderIds(env)])].filter(
    (id) => !approved.has(id),
  );
}

function yamlString(value: string): string {
  return JSON.stringify(value);
}

export function buildOmpListingConfig(providers: readonly ApprovedProvider[], env: Record<string, string>): string {
  const disabled = ompDisabledProviders(providers, env);
  const enabled = providers.map((provider) => yamlString(`${provider.id}/*`));
  return [
    "disabledProviders:",
    ...(disabled.length > 0 ? disabled.map((id) => `  - ${yamlString(id)}`) : ["  []"]),
    "enabledModels:",
    ...(enabled.length > 0 ? enabled.map((id) => `  - ${id}`) : ["  []"]),
  ].join("\n") + "\n";
}

export function writeOmpListingConfig(
  stateDir: string,
  providers: readonly ApprovedProvider[],
  env: Record<string, string>,
): string {
  const dir = path.join(stateDir, "guards");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, "omp-listing-policy.yml");
  const next = buildOmpListingConfig(providers, env);
  try {
    if (fs.readFileSync(file, "utf8") === next) return file;
  } catch {
    // Not written yet.
  }
  fs.writeFileSync(file, next, { mode: 0o600 });
  return file;
}
