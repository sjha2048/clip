import { parseArtifact } from "@clip/shared";

const CONTEXT_MENU_ID = "clip-send-selection";
const COMMAND_SEND_SELECTION = "send-selection-to-clip";
const PENDING_SELECTION_KEY = "clip.pendingSelection";

export interface SelectionPayload {
  id: string;
  artifactKey: string;
  text: string;
  url: string;
  title: string;
  filePath?: string;
  startLine?: number;
  endLine?: number;
  createdAt: number;
}

interface ExtractedSelection {
  text: string;
  url: string;
  title: string;
  filePath?: string;
  startLine?: number;
  endLine?: number;
}

/**
 * Self-contained page extractor serialized into the active tab via
 * `chrome.scripting.executeScript`. Must not reference outer closures.
 */
function extractSelectionInPage(): ExtractedSelection {
  const sel = window.getSelection();
  const text = (sel?.toString() ?? "").replace(/\r\n/g, "\n").trim().slice(0, 8_000);

  let filePath: string | undefined;
  let startLine: number | undefined;
  let endLine: number | undefined;

  if (sel && sel.rangeCount > 0 && text.length > 0) {
    const range = sel.getRangeAt(0);
    const startEl =
      range.startContainer.nodeType === Node.ELEMENT_NODE
        ? (range.startContainer as Element)
        : range.startContainer.parentElement;
    const endEl =
      range.endContainer.nodeType === Node.ELEMENT_NODE
        ? (range.endContainer as Element)
        : range.endContainer.parentElement;

    const findFilePath = (el: Element | null): string | undefined => {
      const holder = el?.closest(
        "[data-path], [data-tagsearch-path], .file[data-file-type], [data-details-container-group='file']",
      );
      if (!holder) return undefined;
      const direct =
        holder.getAttribute("data-path") ||
        holder.getAttribute("data-tagsearch-path") ||
        holder.querySelector<HTMLElement>("[data-path]")?.getAttribute("data-path");
      if (direct) return direct;
      const link = holder.querySelector<HTMLAnchorElement>(".file-info a[title], a.Link--primary[title]");
      return link?.getAttribute("title") || undefined;
    };

    const findLineNumber = (el: Element | null): number | undefined => {
      if (!el) return undefined;
      const direct = el.closest("[data-line-number]");
      const rawDirect = direct?.getAttribute("data-line-number");
      if (rawDirect && /^\d+$/.test(rawDirect)) {
        return Number.parseInt(rawDirect, 10);
      }
      const row = el.closest("tr");
      if (row) {
        const nums = Array.from(row.querySelectorAll<HTMLElement>("[data-line-number]"))
          .map((n) => n.getAttribute("data-line-number"))
          .filter((v): v is string => Boolean(v && /^\d+$/.test(v)));
        const last = nums[nums.length - 1];
        if (last) return Number.parseInt(last, 10);
      }
      return undefined;
    };

    filePath = findFilePath(startEl) ?? findFilePath(endEl);
    const l1 = findLineNumber(startEl);
    const l2 = findLineNumber(endEl);
    if (l1 !== undefined && l2 !== undefined) {
      startLine = Math.min(l1, l2);
      endLine = Math.max(l1, l2);
    } else if (l1 !== undefined || l2 !== undefined) {
      startLine = l1 ?? l2;
      endLine = startLine;
    }
  }

  return {
    text,
    url: window.location.href,
    title: document.title,
    filePath,
    startLine,
    endLine,
  };
}

function enableOpenOnActionClick(): void {
  chrome.sidePanel
    .setPanelBehavior({ openPanelOnActionClick: true })
    .catch(() => {});
}

function registerContextMenu(): void {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: CONTEXT_MENU_ID,
      title: "Send to clip",
      contexts: ["selection"],
    });
  });
}

async function captureAndDispatchSelection(
  tab: chrome.tabs.Tab,
  fallbackText?: string,
): Promise<void> {
  if (!tab.id || !tab.url || !/^https?:\/\//.test(tab.url)) {
    return;
  }

  let extracted: ExtractedSelection | undefined;
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId: tab.id, allFrames: true },
      func: extractSelectionInPage,
    });
    extracted =
      results?.find((r) => Boolean(r.result?.text))?.result ??
      results?.[0]?.result;
  } catch {
    // Restricted page; fall back to contextMenus selectionText if available.
  }

  const text = (extracted?.text || fallbackText || "").replace(/\r\n/g, "\n").trim().slice(0, 8_000);
  if (!text) return;

  const url = extracted?.url || tab.url;
  const title = extracted?.title || tab.title || "";
  const artifact = parseArtifact(url, title);

  const payload: SelectionPayload = {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    artifactKey: artifact.key,
    text,
    url,
    title,
    filePath: extracted?.filePath,
    startLine: extracted?.startLine,
    endLine: extracted?.endLine,
    createdAt: Date.now(),
  };

  try {
    await chrome.storage.session.set({ [PENDING_SELECTION_KEY]: payload });
  } catch {
    // Ignore storage failures and still attempt direct runtime delivery.
  }

  chrome.runtime
    .sendMessage({ type: "clip:send-selection", payload })
    .catch(() => {
      // Side panel is still booting; it will pick up PENDING_SELECTION_KEY on attach.
    });
}

export default defineBackground(() => {
  enableOpenOnActionClick();

  chrome.runtime.onInstalled.addListener(() => {
    enableOpenOnActionClick();
    registerContextMenu();
  });

  chrome.runtime.onStartup.addListener(() => {
    enableOpenOnActionClick();
    registerContextMenu();
  });

  chrome.contextMenus.onClicked.addListener((info, tab) => {
    if (info.menuItemId !== CONTEXT_MENU_ID || !tab?.id) return;
    // Open side panel synchronously inside the user gesture before awaiting script extraction.
    if (tab.windowId !== undefined) {
      chrome.sidePanel.open({ windowId: tab.windowId }).catch(() => {});
    }
    void captureAndDispatchSelection(tab, info.selectionText);
  });

  chrome.commands.onCommand.addListener((command, tab) => {
    if (command !== COMMAND_SEND_SELECTION) return;
    if (tab?.windowId !== undefined) {
      chrome.sidePanel.open({ windowId: tab.windowId }).catch(() => {});
      void captureAndDispatchSelection(tab);
      return;
    }
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      const active = tabs[0];
      if (!active) return;
      if (active.windowId !== undefined) {
        chrome.sidePanel.open({ windowId: active.windowId }).catch(() => {});
      }
      void captureAndDispatchSelection(active);
    });
  });
});
