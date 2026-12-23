/** `chrome.storage.local`: the user opted in to the companion bridge. */
export const COMPANION_ENABLED_KEY = "clip.companion.enabled";
/** `chrome.storage.local`: random ID of this browser profile. */
const COMPANION_PROFILE_KEY = "clip.companion.profile";
/** `chrome.storage.session`: the native host is missing; cleared on browser start. */
export const COMPANION_HOST_MISSING_KEY = "clip.companion.hostMissing";

/** Match pattern for the site of a web URL (match patterns cover every port). */
export function originPattern(url: string): string | undefined {
  if (!/^https?:\/\//.test(url)) return undefined;
  const { protocol, hostname } = new URL(url);
  return `${protocol}//${hostname}/*`;
}

/** Whether the user allowed this site; a temporary `activeTab` grant does not count. */
export async function isSiteAllowed(url: string): Promise<boolean> {
  const origin = originPattern(url);
  return origin ? chrome.permissions.contains({ origins: [origin] }) : false;
}

/** The profile ID, only while the companion is enabled. */
export async function companionProfile(): Promise<string | undefined> {
  const stored = await chrome.storage.local.get([COMPANION_ENABLED_KEY, COMPANION_PROFILE_KEY]);
  const profile = stored[COMPANION_PROFILE_KEY];
  return stored[COMPANION_ENABLED_KEY] && typeof profile === "string" ? profile : undefined;
}

/** Writes the ID together with the opt-in, so no reader sees one without the other. */
export async function setCompanionEnabled(enabled: boolean): Promise<void> {
  const stored = await chrome.storage.local.get(COMPANION_PROFILE_KEY);
  await chrome.storage.local.set({
    [COMPANION_ENABLED_KEY]: enabled,
    [COMPANION_PROFILE_KEY]: stored[COMPANION_PROFILE_KEY] ?? crypto.randomUUID(),
  });
}
