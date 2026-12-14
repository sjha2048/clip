import type { PageContext } from "@clip/shared";

/**
 * Self-contained page extractor serialized into the active tab via
 * `chrome.scripting.executeScript`. Must not reference outer closures.
 */
function extractInPage(): PageContext {
  const selection = (window.getSelection()?.toString() ?? "")
    .trim()
    .slice(0, 8_000);

  const container =
    document.querySelector(
      "main, [role='main'], article, #files, #discussion_bucket",
    ) ?? document.body;

  const rawText = container
    ? (container as HTMLElement).innerText || container.textContent || ""
    : "";

  const text = rawText
    .replace(/\r\n/g, "\n")
    .replace(/[ \t]+$/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
    .slice(0, 36_000);

  return {
    url: window.location.href,
    title: document.title,
    selection: selection || undefined,
    text: text || undefined,
    capturedAt: Date.now(),
  };
}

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

export async function capturePageContext(
  tab: chrome.tabs.Tab,
): Promise<PageContext | undefined> {
  if (!tab.id || !tab.url || !/^https?:\/\//.test(tab.url)) {
    return undefined;
  }

  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: extractInPage,
    });
    const extracted = results?.[0]?.result;
    if (extracted) {
      return extracted;
    }
  } catch {
    // Restricted page (Chrome Web Store, PDF viewer, corporate policy, etc.).
  }

  return {
    url: tab.url,
    title: tab.title ?? "",
    capturedAt: Date.now(),
  };
}
