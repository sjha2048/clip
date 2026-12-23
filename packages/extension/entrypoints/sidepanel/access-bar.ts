import {
  COMPANION_ENABLED_KEY,
  COMPANION_HOST_MISSING_KEY,
  isSiteAllowed,
  originPattern,
  setCompanionEnabled,
} from "../../lib/access";
import { getActiveTab } from "../../lib/page-context";

/** Site access for the current tab, and the companion bridge opt-in. */
export function initAccessBar(): void {
  const allowBtn = document.getElementById("btn-access-allow") as HTMLButtonElement;
  const removeBtn = document.getElementById("btn-access-remove") as HTMLButtonElement;
  const toggleEl = document.getElementById("companion-toggle") as HTMLInputElement;
  const hintEl = document.getElementById("companion-hint")!;

  // Kept current ahead of the click: `permissions.request` must run within the user gesture.
  let origin: string | undefined;
  let seq = 0;

  async function renderSite(): Promise<void> {
    const mine = ++seq;
    const url = (await getActiveTab())?.url;
    const next = url ? originPattern(url) : undefined;
    const allowed = url ? await isSiteAllowed(url) : false;
    if (mine !== seq) return;
    origin = next;
    allowBtn.hidden = !next || allowed;
    allowBtn.title = url && next ? `Clip can then read pages on ${new URL(url).hostname}` : "";
    removeBtn.hidden = !allowed;
  }

  async function renderCompanion(): Promise<void> {
    const [local, session] = await Promise.all([
      chrome.storage.local.get(COMPANION_ENABLED_KEY),
      chrome.storage.session.get(COMPANION_HOST_MISSING_KEY),
    ]);
    toggleEl.checked = Boolean(local[COMPANION_ENABLED_KEY]);
    hintEl.hidden = !(toggleEl.checked && session[COMPANION_HOST_MISSING_KEY]);
  }

  const refreshSite = () => void renderSite();
  // Coming back to the panel tries again, so finishing setup in the app is enough.
  const retryCompanion = () => void chrome.storage.session.remove(COMPANION_HOST_MISSING_KEY);
  window.addEventListener("focus", retryCompanion);
  retryCompanion();

  allowBtn.addEventListener("click", () => {
    if (origin) void chrome.permissions.request({ origins: [origin] }).then(refreshSite, refreshSite);
  });
  removeBtn.addEventListener("click", () => {
    // Rejects for access granted more broadly from Chrome's own settings.
    if (origin) void chrome.permissions.remove({ origins: [origin] }).then(refreshSite, refreshSite);
  });
  toggleEl.addEventListener("change", () => {
    void setCompanionEnabled(toggleEl.checked);
  });

  chrome.tabs.onActivated.addListener(refreshSite);
  chrome.tabs.onUpdated.addListener((_tabId, changeInfo, tab) => {
    if (tab.active && changeInfo.url) refreshSite();
  });
  chrome.permissions.onAdded.addListener(refreshSite);
  chrome.permissions.onRemoved.addListener(refreshSite);
  chrome.storage.onChanged.addListener((changes) => {
    if (changes[COMPANION_ENABLED_KEY] || changes[COMPANION_HOST_MISSING_KEY]) void renderCompanion();
  });

  refreshSite();
  void renderCompanion();
}
