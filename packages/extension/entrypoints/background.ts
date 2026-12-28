import type { PageCapture } from "@clip/shared";
import { COMPANION_ENABLED_KEY, COMPANION_HOST_MISSING_KEY, companionProfile, isSiteAllowed } from "../lib/access";
import { collectPage, parsePage } from "../lib/extract";
import { WindowFocus } from "../lib/focus";
import { bindArtifact, samePage } from "../lib/identity";
import { NativeClient } from "../lib/native-client";
import { capturePageContext } from "../lib/page-context";

/** Capped below the 30 s service worker idle limit so a pending retry still fires. */
const MAX_RECONNECT_DELAY_MS = 25_000;
/** A connection that lasted this long resets the backoff. */
const STABLE_CONNECTION_MS = 60_000;
const EXTRACT_TIMEOUT_MS = 200;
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

  // Only the selection is read through activeTab. The page's identity comes from the same
  // resolution the side panel uses, so both arrive at one key.
  const [results, context, profile] = await Promise.all([
    chrome.scripting
      .executeScript({ target: { tabId: tab.id, allFrames: true }, func: collectPage, args: [true] })
      // Restricted page; fall back to contextMenus selectionText if available.
      .catch(() => undefined),
    capturePageContext(tab),
    companionProfile(),
  ]);
  const extracted = results?.find((r) => Boolean(r.result?.selection))?.result ?? results?.[0]?.result;

  const text = (extracted?.selection || fallbackText || "").replace(/\r\n/g, "\n").trim().slice(0, 8_000);
  if (!text) return;

  const url = context?.url || tab.url;
  const title = context?.title || tab.title || "";
  const artifact = bindArtifact(url, title, profile);

  const payload: SelectionPayload = {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    artifactKey: artifact.key,
    text,
    url,
    title,
    filePath: extracted?.diffLines?.filePath,
    startLine: extracted?.diffLines?.startLine,
    endLine: extracted?.diffLines?.endLine,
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

const windowFocus = new WindowFocus();

/** Active tab of the normal window the user is in, or left moments ago. */
async function focusedTab(): Promise<chrome.tabs.Tab | undefined> {
  for (const id of windowFocus.candidates(Date.now())) {
    const win = await chrome.windows.get(id, { populate: true }).catch(() => undefined);
    if (win?.type === "normal") return win.tabs?.find((tab) => tab.active);
  }
  return undefined;
}

/** Undefined when the active tab is not, or stops being, the requested page. */
async function captureRequestedPage(url: string): Promise<PageCapture | undefined> {
  const tab = await focusedTab();
  if (!tab?.id || !tab.url || !samePage(tab.url, url)) return undefined;
  const unread = { url: tab.url, title: tab.title ?? "", coverage: "url-only" } as const;
  const denied: PageCapture = { ...unread, accessState: "denied" };

  if (!(await isSiteAllowed(tab.url))) return denied;

  // `null` marks a page too slow to read within the reply budget.
  const overdue = Promise.withResolvers<null>();
  const timer = setTimeout(overdue.resolve, EXTRACT_TIMEOUT_MS, null);
  const raw = await Promise.race([
    chrome.scripting
      .executeScript({ target: { tabId: tab.id }, func: collectPage, injectImmediately: true })
      .then(
        (results) => results[0]?.result,
        () => undefined,
      ),
    overdue.promise,
  ]);
  clearTimeout(timer);

  const after = await focusedTab();
  if (after?.id !== tab.id || after.url !== tab.url) return undefined;
  if (raw === null) return { ...unread, accessState: "authorized" };
  if (!raw) return denied;
  return samePage(raw.url, url) ? parsePage(raw) : undefined;
}

const companion = new NativeClient({
  onMessage: (message) => {
    if (message.type !== "capture_request") return;
    const { requestId } = message;
    void captureRequestedPage(message.url)
      .catch((err) => {
        console.warn("clip: could not capture the requested page", err);
        return undefined;
      })
      .then((capture) => companion.send({ type: "capture_result", requestId, capture }));
  },
  onDisconnect: handleCompanionDisconnect,
});
let reconnectTimer: number | undefined;
let reconnectAttempt = 0;
let connectedAt = 0;

async function connectCompanion(): Promise<void> {
  clearTimeout(reconnectTimer);
  const [profile, session] = await Promise.all([
    companionProfile(),
    chrome.storage.session.get(COMPANION_HOST_MISSING_KEY),
  ]);
  if (!profile || session[COMPANION_HOST_MISSING_KEY] || companion.connected) return;
  connectedAt = Date.now();
  companion.connect();
  companion.send({ type: "companion_hello", profile });
}

function handleCompanionDisconnect(reason: string): void {
  // Not installed for this extension: wait for a browser start or the user.
  if (/host not found|is forbidden/i.test(reason)) {
    void chrome.storage.session.set({ [COMPANION_HOST_MISSING_KEY]: true });
    return;
  }
  if (Date.now() - connectedAt >= STABLE_CONNECTION_MS) reconnectAttempt = 0;
  const delay = Math.min(1_000 * 2 ** reconnectAttempt++, MAX_RECONNECT_DELAY_MS);
  clearTimeout(reconnectTimer);
  reconnectTimer = self.setTimeout(() => void connectCompanion(), delay);
}

async function restartCompanion(): Promise<void> {
  clearTimeout(reconnectTimer);
  reconnectAttempt = 0;
  companion.disconnect();
  await chrome.storage.session.remove(COMPANION_HOST_MISSING_KEY);
  await connectCompanion();
}

export default defineBackground(() => {
  enableOpenOnActionClick();
  chrome.windows.onFocusChanged.addListener((windowId) => windowFocus.change(windowId, Date.now()));
  void chrome.windows.getLastFocused().then((win) => {
    if (win.focused && win.id !== undefined) windowFocus.seed(win.id);
  });
  void connectCompanion();

  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName === "local" && changes[COMPANION_ENABLED_KEY]) void restartCompanion();
    // The side panel clears the missing-host flag to ask for another attempt.
    const missing = areaName === "session" ? changes[COMPANION_HOST_MISSING_KEY] : undefined;
    if (missing && !missing.newValue) void connectCompanion();
  });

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
