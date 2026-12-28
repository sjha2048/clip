import type { PageContext } from "@clip/shared";
import { isSiteAllowed } from "./access";
import { collectPage, parsePage } from "./extract";
import { toPageContext } from "./identity";

export async function getActiveTab(
  windowId?: number,
): Promise<chrome.tabs.Tab | null> {
  try {
    const tabs = await chrome.tabs.query(
      windowId !== undefined
        ? { active: true, windowId }
        : { active: true, currentWindow: true },
    );
    return tabs[0] ?? null;
  } catch {
    return null;
  }
}

/**
 * Automatic capture: the page is read only on sites the user allowed, so an
 * `activeTab` grant from a selection command never exposes the page body.
 */
export async function capturePageContext(
  tab: chrome.tabs.Tab,
): Promise<PageContext | undefined> {
  if (!tab.id || !tab.url || !/^https?:\/\//.test(tab.url)) {
    return undefined;
  }
  const unread = { url: tab.url, title: tab.title ?? "", capturedAt: Date.now() };
  if (!(await isSiteAllowed(tab.url))) return unread;

  const results = await chrome.scripting
    .executeScript({ target: { tabId: tab.id }, func: collectPage })
    // Restricted page (Chrome Web Store, PDF viewer, corporate policy, etc.).
    .catch(() => undefined);
  const raw = results?.[0]?.result;
  if (!raw) return unread;

  try {
    return toPageContext(parsePage(raw), Date.now());
  } catch (err) {
    console.warn("clip: could not read the page", err);
    return unread;
  }
}
