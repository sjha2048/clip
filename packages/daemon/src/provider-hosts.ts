import type { ApprovedProvider } from "@clip/shared";

export function hostMatches(host: string, pattern: string): boolean {
  const normalizedHost = host.trim().toLowerCase().replace(/\.$/, "");
  const normalizedPattern = pattern.trim().toLowerCase().replace(/\.$/, "");
  if (!normalizedHost || !normalizedPattern) return false;
  if (normalizedPattern === "*") return true;
  if (normalizedPattern.startsWith("*.")) {
    const suffix = normalizedPattern.slice(1);
    return normalizedHost.endsWith(suffix) && normalizedHost.length > suffix.length;
  }
  return normalizedHost === normalizedPattern;
}

/** The channel a model uses is a hostname; a model without one cannot be checked and is refused. */
export function baseUrlAllowed(baseUrl: string | undefined, provider: ApprovedProvider): boolean {
  if (!baseUrl || typeof baseUrl !== "string") return false;
  let host: string;
  try {
    host = new URL(baseUrl).hostname.toLowerCase();
  } catch {
    return false;
  }
  return provider.hosts.some((pattern) => hostMatches(host, pattern));
}
