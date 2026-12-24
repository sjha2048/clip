import "@xterm/xterm/css/xterm.css";
import { Terminal, type ITheme } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import {
  DEFAULT_HARNESS,
  DEFAULT_SESSION_KEY,
  type Artifact,
  type HarnessDescriptor,
  type LocalRepoDescriptor,
  type ModelState,
  type PageContext,
  type PendingApproval,
  type PrThread,
  type ServerMessage,
  type WorkstreamInfo,
  type WorktreeInfo,
} from "@clip/shared";
import { COMPANION_ENABLED_KEY, companionProfile } from "../../lib/access";
import { bindArtifact } from "../../lib/identity";
import { NativeClient } from "../../lib/native-client";
import { capturePageContext, getActiveTab } from "../../lib/page-context";
import { initAccessBar } from "./access-bar";

type PanelState =
  | "connecting"
  | "connected"
  | "exited"
  | "disconnected"
  | "error";

const RECONNECT_DELAYS_MS = [500, 1500, 3000] as const;
const RESIZE_DEBOUNCE_MS = 50;
const TAB_SYNC_DEBOUNCE_MS = 120;

const DARK_THEME: ITheme = {
  background: "#111217",
  foreground: "#f4f5f7",
  cursor: "#ffffff",
  cursorAccent: "#111217",
  selectionBackground: "rgba(255, 255, 255, 0.2)",
  black: "#1b1f27",
  red: "#f06868",
  green: "#4ec26b",
  yellow: "#e5b567",
  blue: "#6ca6f2",
  magenta: "#c792ea",
  cyan: "#56c2d6",
  white: "#d5dae4",
  brightBlack: "#5c6678",
  brightRed: "#ff8585",
  brightGreen: "#72d88b",
  brightYellow: "#f3cb85",
  brightBlue: "#8ec0ff",
  brightMagenta: "#d9b0f5",
  brightCyan: "#7ad9ea",
  brightWhite: "#ffffff",
};

const LIGHT_THEME: ITheme = {
  background: "#ffffff",
  foreground: "#16171d",
  cursor: "#16171d",
  cursorAccent: "#ffffff",
  selectionBackground: "rgba(22, 23, 29, 0.14)",
  black: "#24292f",
  red: "#cf222e",
  green: "#1a7f37",
  yellow: "#9a6700",
  blue: "#0969da",
  magenta: "#8250df",
  cyan: "#1b7c83",
  white: "#6e7781",
  brightBlack: "#57606a",
  brightRed: "#a40e26",
  brightGreen: "#2da44e",
  brightYellow: "#bf8700",
  brightBlue: "#218bff",
  brightMagenta: "#a475f9",
  brightCyan: "#3192aa",
  brightWhite: "#8c959f",
};

function requireElement<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing required element #${id}`);
  return el as T;
}

const appEl = requireElement<HTMLDivElement>("app");
const sessionLabelEl = requireElement<HTMLSpanElement>("session-label");
const statusEl = requireElement<HTMLSpanElement>("status");
const statusTextEl = requireElement<HTMLSpanElement>("status-text");
const threadsBtn = requireElement<HTMLButtonElement>("btn-threads");
const workstreamSelectEl = requireElement<HTMLSelectElement>("workstream-select");
const wsCreateFormEl = requireElement<HTMLFormElement>("ws-create");
const wsInputEl = requireElement<HTMLInputElement>("ws-input");
const wsCancelBtn = requireElement<HTMLButtonElement>("ws-cancel");
const approvalBarEl = requireElement<HTMLElement>("approval-bar");
const approvalSummaryEl = requireElement<HTMLSpanElement>("approval-summary");
const approvalCountEl = requireElement<HTMLSpanElement>("approval-count");
const approvalPreviewEl = requireElement<HTMLPreElement>("approval-preview");
const approveBtn = requireElement<HTMLButtonElement>("btn-approve");
const rejectBtn = requireElement<HTMLButtonElement>("btn-reject");
const threadsDrawerEl = requireElement<HTMLElement>("threads-drawer");
const wtStatusEl = requireElement<HTMLSpanElement>("wt-status");
const wtRemoveBtn = requireElement<HTMLButtonElement>("btn-wt-remove");
const threadsRefreshBtn = requireElement<HTMLButtonElement>("btn-threads-refresh");
const threadsCloseBtn = requireElement<HTMLButtonElement>("btn-threads-close");
const threadsListEl = requireElement<HTMLDivElement>("threads-list");
const repoSelectEl = requireElement<HTMLSelectElement>("repo-select");
const harnessSelectEl = requireElement<HTMLSelectElement>("harness-select");
const modelSelectEl = requireElement<HTMLSelectElement>("model-select");
const restartBtn = requireElement<HTMLButtonElement>("btn-restart");
const reconnectBtn = requireElement<HTMLButtonElement>("btn-reconnect");
const bannerEl = requireElement<HTMLElement>("banner");
const bannerBodyEl = requireElement<HTMLDivElement>("banner-body");
const bannerCloseBtn = requireElement<HTMLButtonElement>("banner-close");
const terminalEl = requireElement<HTMLElement>("terminal");

const darkQuery = window.matchMedia("(prefers-color-scheme: dark)");

const term = new Terminal({
  cursorBlink: true,
  macOptionIsMeta: true,
  fontFamily: '"JetBrains Mono", "SF Mono", Menlo, monospace',
  fontSize: 12.5,
  lineHeight: 1.35,
  scrollback: 5000,
  theme: darkQuery.matches ? DARK_THEME : LIGHT_THEME,
});

const fitAddon = new FitAddon();
term.loadAddon(fitAddon);
term.open(terminalEl);

// Prevent Chrome's side panel from intercepting terminal control keys (Ctrl+C,
// Escape, Shift+Enter, Ctrl+R/L/W/D/O/etc.) while preserving native Cmd+C/V.
const PASSTHROUGH_CTRL_KEYS: Record<string, true> = {
  a: true,
  b: true,
  d: true,
  e: true,
  f: true,
  g: true,
  h: true,
  j: true,
  k: true,
  l: true,
  n: true,
  o: true,
  p: true,
  r: true,
  t: true,
  u: true,
  w: true,
  x: true,
  y: true,
  z: true,
};

term.attachCustomKeyEventHandler((event) => {
  if (event.type !== "keydown") return true;

  const keyLower = event.key.toLowerCase();

  // Native macOS Cmd+C / Cmd+V (or Ctrl+Shift+C / Ctrl+Shift+V).
  if (event.metaKey && keyLower === "c") {
    if (term.hasSelection()) {
      void navigator.clipboard?.writeText(term.getSelection()).catch(() => {});
      event.preventDefault();
    }
    return false;
  }
  if (event.metaKey && keyLower === "v") {
    return false;
  }
  if (event.ctrlKey && event.shiftKey && !event.metaKey && !event.altKey) {
    if (keyLower === "c" && term.hasSelection()) {
      void navigator.clipboard?.writeText(term.getSelection()).catch(() => {});
      event.preventDefault();
      return false;
    }
    if (keyLower === "v") {
      return false;
    }
  }

  // Always deliver Ctrl+C as ETX (\x03) directly to the PTY so Chrome never swallows it.
  if (event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey && keyLower === "c") {
    event.preventDefault();
    if (client.connected) {
      client.send({ type: "input", key: currentArtifact.key, data: "\x03" });
    }
    return false;
  }

  // Shift+Enter inserts a newline in pi / readline TUIs instead of submitting.
  if (event.key === "Enter" && event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey) {
    event.preventDefault();
    if (client.connected) {
      client.send({ type: "input", key: currentArtifact.key, data: "\x1b\r" });
    }
    return false;
  }

  // Escape interrupts active agent turns in pi; prevent Chrome side panel from eating it.
  if (event.key === "Escape" && !event.metaKey) {
    event.preventDefault();
    return true;
  }

  // Common Ctrl+<key> terminal chords: block Chrome shortcuts (reload, focus URL bar, close tab).
  if (event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey && PASSTHROUGH_CTRL_KEYS[keyLower]) {
    event.preventDefault();
    return true;
  }

  return true;
});

darkQuery.addEventListener("change", (event) => {
  term.options.theme = event.matches ? DARK_THEME : LIGHT_THEME;
});

const PENDING_SELECTION_KEY = "clip.pendingSelection";
const SELECTION_MAX_AGE_MS = 30_000;

interface SelectionPayload {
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

let panelWindowId: number | undefined;
let pendingSelection: SelectionPayload | undefined;
let lastInjectedSelectionId: string | undefined;
let currentArtifact: Artifact = {
  key: DEFAULT_SESSION_KEY,
  kind: "scratch",
  label: DEFAULT_SESSION_KEY,
};
let currentContext: PageContext | undefined;
let syncSeq = 0;
let connectSeq = 0;
let tabSyncTimer: number | null = null;
let pendingFullSync = false;

sessionLabelEl.textContent = currentArtifact.label;
sessionLabelEl.title = currentArtifact.label;

const NEW_WORKSTREAM_VALUE = "__new__";

let activeHarness: string = DEFAULT_HARNESS.name;
let knownHarnesses: HarnessDescriptor[] = [{ id: activeHarness, label: activeHarness }];
let modelState: ModelState | undefined;
let knownRepos: LocalRepoDescriptor[] = [];
let activeRepoRoot: string | undefined;
let knownWorkstreams: WorkstreamInfo[] = [];
let activeWorkstreamId: string | undefined;
let activeThreads: PrThread[] = [];
let activeWorktree: WorktreeInfo | undefined;
let activeApprovals: PendingApproval[] = [];
let threadsDrawerOpen = false;
let threadsLoading = false;
let approvalDecidingId: string | undefined;
let wtRemoving = false;

function isDisconnectedOrConnecting(): boolean {
  const st = appEl.dataset.state;
  return st === "disconnected" || st === "connecting" || !client.connected;
}

function renderThreadsButton(): void {
  const visible = currentArtifact.kind === "github-pr";
  threadsBtn.hidden = !visible;
  if (!visible) return;
  const unresolvedCount = activeThreads.filter((t) => !t.isResolved).length;
  threadsBtn.textContent = unresolvedCount > 0 ? `Threads (${unresolvedCount})` : "Threads";
}

function renderWorktreeStatus(): void {
  if (!activeWorktree) {
    wtStatusEl.textContent = "";
    wtStatusEl.title = "";
    wtStatusEl.hidden = true;
    wtRemoveBtn.hidden = true;
    wtRemoveBtn.disabled = true;
    return;
  }
  wtStatusEl.textContent = activeWorktree.dirty
    ? `worktree: ${activeWorktree.branch} (dirty)`
    : `worktree: ${activeWorktree.branch}`;
  wtStatusEl.title = `${activeWorktree.path} (${activeWorktree.headSha.slice(0, 7)})`;
  wtStatusEl.hidden = false;
  wtRemoveBtn.hidden = false;
  wtRemoveBtn.disabled = wtRemoving || isDisconnectedOrConnecting();
}

function closeThreadsDrawer(): void {
  if (!threadsDrawerOpen && threadsDrawerEl.hidden) return;
  threadsDrawerOpen = false;
  threadsDrawerEl.hidden = true;
  scheduleFitAndResize();
  term.focus();
}

function requestPrThreads(): void {
  if (!client.connected || currentArtifact.kind !== "github-pr") return;
  threadsLoading = true;
  threadsRefreshBtn.disabled = true;
  renderThreadsList();
  client.send({
    type: "pr_threads",
    key: currentArtifact.key,
    artifact: currentArtifact,
  });
}

function renderThreadsList(): void {
  threadsRefreshBtn.disabled = threadsLoading || isDisconnectedOrConnecting();

  if (threadsLoading) {
    const empty = document.createElement("div");
    empty.className = "threads-empty";
    empty.textContent = "Loading threads…";
    threadsListEl.replaceChildren(empty);
    return;
  }

  const unresolved = activeThreads.filter((t) => !t.isResolved);
  if (unresolved.length === 0) {
    const empty = document.createElement("div");
    empty.className = "threads-empty";
    empty.textContent = "No unresolved review threads.";
    threadsListEl.replaceChildren(empty);
    return;
  }

  const rows: HTMLDivElement[] = [];
  for (const thread of unresolved) {
    const latest = thread.comments[thread.comments.length - 1] ?? thread.comments[0];
    const loc = thread.line !== null ? `${thread.path}:${thread.line}` : thread.path;

    const row = document.createElement("div");
    row.className = "thread-row";

    const content = document.createElement("div");
    content.className = "thread-content";

    const meta = document.createElement("div");
    meta.className = "thread-meta";

    const locEl = document.createElement("span");
    locEl.className = "thread-loc";
    locEl.textContent = loc;
    locEl.title = loc;
    meta.appendChild(locEl);

    if (latest?.author) {
      const authorEl = document.createElement("span");
      authorEl.className = "thread-author";
      authorEl.textContent = `@${latest.author}`;
      meta.appendChild(authorEl);
    }

    const bodyEl = document.createElement("div");
    bodyEl.className = "thread-body";
    bodyEl.textContent = (latest?.body ?? "").replace(/\s+/g, " ").trim();

    content.append(meta, bodyEl);

    const actionBtn = document.createElement("button");
    actionBtn.className = "btn btn-secondary thread-action";
    actionBtn.type = "button";
    actionBtn.textContent = "Address";
    actionBtn.addEventListener("click", () => {
      if (!client.connected) return;
      const { cols, rows: termRows } = fitTerminal();
      lastSentCols = cols;
      lastSentRows = termRows;
      client.send({
        type: "address_thread",
        key: currentArtifact.key,
        cols,
        rows: termRows,
        harness: activeHarness,
        artifact: currentArtifact,
        context: currentContext,
        thread,
      });
      closeThreadsDrawer();
    });

    row.append(content, actionBtn);
    rows.push(row);
  }

  threadsListEl.replaceChildren(...rows);
}

function formatApprovalPreview(item: PendingApproval): string {
  const body = item.payload.body?.trim();
  if (body) return body;
  const parts: string[] = [];
  if (item.payload.branch) parts.push(`branch: ${item.payload.branch}`);
  if (item.payload.commitSha) parts.push(`commit: ${item.payload.commitSha}`);
  return parts.join("\n");
}

function renderApprovalBar(): void {
  const pending = activeApprovals.filter((a) => a.status === "pending");
  const item = pending[0];
  if (!item) {
    approvalDecidingId = undefined;
    if (!approvalBarEl.hidden) {
      approvalBarEl.hidden = true;
      scheduleFitAndResize();
    }
    return;
  }
  approvalSummaryEl.textContent = item.summary;
  approvalCountEl.textContent = pending.length > 1 ? `1 of ${pending.length}` : "";

  const preview = formatApprovalPreview(item);
  if (preview.length > 0) {
    approvalPreviewEl.textContent = preview;
    approvalPreviewEl.hidden = false;
  } else {
    approvalPreviewEl.textContent = "";
    approvalPreviewEl.hidden = true;
  }

  const busy = approvalDecidingId === item.id || isDisconnectedOrConnecting();
  approveBtn.disabled = busy;
  rejectBtn.disabled = busy;
  approvalBarEl.hidden = false;
  scheduleFitAndResize();
}

function decideCurrentApproval(decision: "approve" | "reject"): void {
  if (!client.connected) return;
  const item = activeApprovals.find((a) => a.status === "pending");
  if (!item || approvalDecidingId === item.id) return;
  approvalDecidingId = item.id;
  approveBtn.disabled = true;
  rejectBtn.disabled = true;
  client.send({
    type: "approval_decide",
    key: currentArtifact.key,
    id: item.id,
    decision,
  });
}

function resetAuthorLoopState(): void {
  activeThreads = [];
  activeWorktree = undefined;
  activeApprovals = [];
  threadsDrawerOpen = false;
  threadsLoading = false;
  approvalDecidingId = undefined;
  wtRemoving = false;
  const layoutChanged = !threadsDrawerEl.hidden || !approvalBarEl.hidden;
  threadsDrawerEl.hidden = true;
  approvalBarEl.hidden = true;
  renderThreadsButton();
  renderWorktreeStatus();
  if (layoutChanged) {
    scheduleFitAndResize();
  }
}

function renderWorkstreamOptions(list: WorkstreamInfo[], selectedId?: string): void {
  knownWorkstreams = list;
  const visible = currentArtifact.kind !== "scratch";
  workstreamSelectEl.hidden = !visible;
  if (!visible) return;

  const opts: HTMLOptionElement[] = [];
  const noneOpt = document.createElement("option");
  noneOpt.value = "";
  noneOpt.textContent = selectedId ? "Unlink" : "Link…";
  opts.push(noneOpt);

  for (const ws of list) {
    const opt = document.createElement("option");
    opt.value = ws.id;
    opt.textContent = `${ws.name} (${ws.artifacts.length})`;
    opts.push(opt);
  }

  const newOpt = document.createElement("option");
  newOpt.value = NEW_WORKSTREAM_VALUE;
  newOpt.textContent = "+ New…";
  opts.push(newOpt);

  workstreamSelectEl.replaceChildren(...opts);
  workstreamSelectEl.value = selectedId && list.some((w) => w.id === selectedId) ? selectedId : "";
}

function closeWorkstreamCreator(): void {
  if (wsCreateFormEl.hidden) return;
  wsCreateFormEl.hidden = true;
  wsInputEl.value = "";
  renderWorkstreamOptions(knownWorkstreams, activeWorkstreamId);
  scheduleFitAndResize();
  term.focus();
}

function shouldShowRepoPicker(artifact: Artifact): boolean {
  return (
    artifact.kind !== "github-pr" &&
    artifact.kind !== "github-issue" &&
    artifact.kind !== "github-run" &&
    artifact.kind !== "github-repo" &&
    artifact.kind !== "scratch"
  );
}

function renderRepoOptions(repos: LocalRepoDescriptor[], selectedRoot?: string): void {
  knownRepos = repos;
  const visible = shouldShowRepoPicker(currentArtifact) && (repos.length > 0 || Boolean(selectedRoot));
  repoSelectEl.hidden = !visible;
  if (!visible) return;

  const opts: HTMLOptionElement[] = [];
  const noneOpt = document.createElement("option");
  noneOpt.value = "";
  noneOpt.textContent = "No repo";
  opts.push(noneOpt);

  let hasSelected = !selectedRoot;
  for (const repo of repos) {
    const opt = document.createElement("option");
    opt.value = repo.path;
    opt.textContent = repo.name;
    opt.title = repo.remote ? `${repo.remote} (${repo.path})` : repo.path;
    if (repo.path === selectedRoot) hasSelected = true;
    opts.push(opt);
  }

  if (selectedRoot && !hasSelected) {
    const customOpt = document.createElement("option");
    customOpt.value = selectedRoot;
    customOpt.textContent = selectedRoot.split("/").pop() || selectedRoot;
    customOpt.title = selectedRoot;
    opts.push(customOpt);
  }

  repoSelectEl.replaceChildren(...opts);
  repoSelectEl.value = selectedRoot ?? "";
}

function renderHarnessOptions(list: HarnessDescriptor[], selectedId: string): void {
  const items = list.some((h) => h.id === selectedId)
    ? list
    : [{ id: selectedId, label: selectedId }, ...list];
  knownHarnesses = items;
  harnessSelectEl.replaceChildren(
    ...items.map((h) => {
      const opt = document.createElement("option");
      opt.value = h.id;
      opt.textContent = h.label;
      return opt;
    }),
  );
  harnessSelectEl.value = selectedId;
}

renderHarnessOptions(knownHarnesses, activeHarness);
function modelRows(state: ModelState): string[] {
  const byHarness = state.modelsByHarness?.[activeHarness] ?? state.models;
  const rows: string[] = [];
  for (const provider of state.approvedProviders) {
    const entry = byHarness.find((m) => m.provider === provider.id);
    for (const model of entry?.models ?? []) rows.push(`${provider.id}/${model}`);
  }
  return rows;
}

function renderModelOptions(state: ModelState): void {
  modelState = state;
  const rows = modelRows(state);
  const selected =
    ptyModelSelector ??
    state.effective?.selector ??
    state.saved.model ??
    rows[0] ??
    "";
  const opts = rows.map((selector) => {
    const opt = document.createElement("option");
    opt.value = selector;
    opt.textContent = selector;
    return opt;
  });
  if (selected && !rows.includes(selected)) {
    const opt = document.createElement("option");
    opt.value = selected;
    opt.textContent = selected;
    opts.unshift(opt);
  }
  if (opts.length === 0) {
    const opt = document.createElement("option");
    opt.value = "";
    opt.textContent = state.reason ? "No approved model" : "Loading models…";
    opts.push(opt);
  }
  modelSelectEl.replaceChildren(...opts);
  modelSelectEl.value = selected;
  modelSelectEl.disabled = isDisconnectedOrConnecting() || rows.length === 0;
  modelSelectEl.title = state.reason ?? "";
}

let ptyModelSelector: string | undefined;


let reconnectAttempt = 0;
let reconnectTimer: number | null = null;
let resizeTimer: number | null = null;
let lastSentCols = 0;
let lastSentRows = 0;

function formatSelectionForPrompt(payload: SelectionPayload): string {
  let header: string;
  if (payload.filePath) {
    const linePart =
      payload.startLine !== undefined
        ? payload.endLine !== undefined && payload.endLine !== payload.startLine
          ? `:${payload.startLine}-${payload.endLine}`
          : `:${payload.startLine}`
        : "";
    header = `From ${payload.filePath}${linePart}:`;
  } else if (payload.title) {
    header = `From "${payload.title}" (${payload.url}):`;
  } else {
    header = `From ${payload.url}:`;
  }
  const fence = payload.text.includes("```") ? "````" : "```";
  return `${header}\n${fence}\n${payload.text}\n${fence}\n`;
}

function tryFlushPendingSelection(): void {
  const payload = pendingSelection;
  if (!payload) return;
  if (Date.now() - payload.createdAt > SELECTION_MAX_AGE_MS) {
    pendingSelection = undefined;
    return;
  }
  if (payload.id === lastInjectedSelectionId) {
    pendingSelection = undefined;
    return;
  }
  if (!client.connected || appEl.dataset.state !== "connected") {
    return;
  }
  if (payload.artifactKey !== currentArtifact.key) {
    scheduleTabSync(false);
    return;
  }

  pendingSelection = undefined;
  lastInjectedSelectionId = payload.id;
  chrome.storage?.session?.remove(PENDING_SELECTION_KEY).catch(() => {});

  const formatted = formatSelectionForPrompt(payload);
  // Use bracketed paste so multi-line selections land in pi's input buffer without prematurely submitting.
  client.send({
    type: "input",
    key: currentArtifact.key,
    data: `\x1b[200~${formatted}\x1b[201~`,
  });
  term.focus();
}

function queueSelection(payload: SelectionPayload): void {
  if (!payload?.text || payload.id === lastInjectedSelectionId) return;
  if (Date.now() - payload.createdAt > SELECTION_MAX_AGE_MS) return;
  pendingSelection = payload;
  tryFlushPendingSelection();
}

async function consumeStoredSelection(): Promise<void> {
  try {
    const stored = await chrome.storage?.session?.get(PENDING_SELECTION_KEY);
    const payload = stored?.[PENDING_SELECTION_KEY] as SelectionPayload | undefined;
    if (payload) {
      queueSelection(payload);
    }
  } catch {
    // Ignore storage access errors.
  }
}

function fitTerminal(): { cols: number; rows: number } {
  try {
    fitAddon.fit();
  } catch {
    // Container not laid out yet; fall back to current dimensions.
  }
  return {
    cols: Math.max(2, term.cols || 80),
    rows: Math.max(2, term.rows || 24),
  };
}

function setState(state: PanelState, exitCode?: number): void {
  appEl.dataset.state = state;

  switch (state) {
    case "connected":
      statusEl.hidden = true;
      break;
    case "connecting":
      statusEl.hidden = false;
      statusTextEl.textContent = "Connecting";
      break;
    case "exited":
      statusEl.hidden = false;
      statusTextEl.textContent =
        exitCode === undefined ? "Exited" : `Exited (${exitCode})`;
      break;
    case "disconnected":
      statusEl.hidden = false;
      statusTextEl.textContent = "Disconnected";
      break;
    case "error":
      statusEl.hidden = false;
      statusTextEl.textContent = "Error";
      break;
  }

  const inactive = state === "disconnected" || state === "connecting";
  threadsBtn.disabled = inactive;
  threadsRefreshBtn.disabled = inactive || threadsLoading;
  wtRemoveBtn.disabled = inactive || wtRemoving;
  workstreamSelectEl.disabled = inactive;
  repoSelectEl.disabled = inactive;
  harnessSelectEl.disabled = inactive;
  modelSelectEl.disabled = inactive || !modelState || modelRows(modelState).length === 0;
  const currentPending = activeApprovals.find((a) => a.status === "pending");
  const approvalBusy =
    inactive || !currentPending || approvalDecidingId === currentPending.id;
  approveBtn.disabled = approvalBusy;
  rejectBtn.disabled = approvalBusy;
  restartBtn.disabled = state === "disconnected";
  restartBtn.classList.toggle("btn-primary", state === "exited");
  reconnectBtn.hidden = state !== "disconnected";
  reconnectBtn.disabled = state !== "disconnected";
}

function showBannerText(text: string): void {
  bannerBodyEl.textContent = text;
  bannerEl.hidden = false;
  scheduleFitAndResize();
}

function showHostSetupBanner(): void {
  bannerBodyEl.replaceChildren(
    document.createTextNode("Local helper not registered. Run "),
    Object.assign(document.createElement("code"), {
      textContent: "bun add -g @sjha2048/clip-daemon && clip install-host",
    }),
    document.createTextNode(", then click Reconnect."),
  );
  bannerEl.hidden = false;
  scheduleFitAndResize();
}

function hideBanner(): void {
  if (bannerEl.hidden) return;
  bannerEl.hidden = true;
  scheduleFitAndResize();
}

function clearReconnectTimer(): void {
  if (reconnectTimer !== null) {
    window.clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
}

function sendResizeIfChanged(cols: number, rows: number): void {
  if (!client.connected) return;
  if (cols === lastSentCols && rows === lastSentRows) return;
  lastSentCols = cols;
  lastSentRows = rows;
  client.send({ type: "resize", key: currentArtifact.key, cols, rows });
}

function scheduleFitAndResize(): void {
  if (resizeTimer !== null) {
    window.clearTimeout(resizeTimer);
  }
  resizeTimer = window.setTimeout(() => {
    resizeTimer = null;
    const { cols, rows } = fitTerminal();
    sendResizeIfChanged(cols, rows);
  }, RESIZE_DEBOUNCE_MS);
}

function handleServerMessage(msg: ServerMessage): void {
  switch (msg.type) {
    case "attached": {
      if (msg.session.key !== currentArtifact.key) return;
      reconnectAttempt = 0;
      clearReconnectTimer();
      hideBanner();

      activeHarness = msg.session.harness;
      ptyModelSelector = msg.session.modelSelector;
      activeRepoRoot = msg.session.repoRoot;
      activeWorkstreamId = msg.session.workstream;
      wtRemoving = false;
      renderHarnessOptions(knownHarnesses, activeHarness);
      renderRepoOptions(knownRepos, activeRepoRoot);
      renderWorkstreamOptions(knownWorkstreams, activeWorkstreamId);
      renderThreadsButton();
      renderWorktreeStatus();
      sessionLabelEl.textContent = currentArtifact.label;
      sessionLabelEl.title = msg.session.worktreePath
        ? `${currentArtifact.label} (worktree: ${msg.session.worktreePath})`
        : msg.session.repoRoot
          ? `${currentArtifact.label} (${msg.session.repoRoot})`
          : currentArtifact.url ?? currentArtifact.label;

      if (!msg.session.alive && msg.session.exitCode !== null) {
        setState("exited", msg.session.exitCode);
      } else {
        setState("connected");
      }

      if (msg.reattached) {
        term.reset();
      }

      if (threadsDrawerOpen && currentArtifact.kind === "github-pr") {
        requestPrThreads();
      }

      const { cols, rows } = fitTerminal();
      sendResizeIfChanged(cols, rows);
      term.focus();
      tryFlushPendingSelection();
      void consumeStoredSelection();
      return;
    }

    case "out": {
      if (msg.key !== currentArtifact.key) return;
      term.write(msg.data);
      return;
    }

    case "exit": {
      if (msg.key !== currentArtifact.key) return;
      term.write(`\r\n\x1b[2m[exited (${msg.code})]\x1b[0m\r\n`);
      setState("exited", msg.code);
      return;
    }

    case "error": {
      if (msg.key && msg.key !== currentArtifact.key) return;
      if (threadsLoading) {
        threadsLoading = false;
        renderThreadsList();
      }
      if (approvalDecidingId) {
        approvalDecidingId = undefined;
        renderApprovalBar();
      }
      if (wtRemoving) {
        wtRemoving = false;
        renderWorktreeStatus();
      }
      setState("error");
      showBannerText(msg.message);
      return;
    }

    case "harnesses": {
      const valid = msg.harnesses.some((h) => h.id === activeHarness);
      const selected = valid ? activeHarness : msg.defaultHarness;
      if (!valid && selected) activeHarness = selected;
      renderHarnessOptions(msg.harnesses, selected);
      return;
    }

    case "model_state": {
      const state = msg.state;
      modelState = state;
      const installed = state.harnesses;
      const attachedHarness = activeHarness;
      const valid = installed.some((h) => h.id === attachedHarness);
      if (!valid) {
        activeHarness =
          state.effective?.harness ??
          state.saved.harness ??
          installed[0]?.id ??
          attachedHarness;
      }
      renderHarnessOptions(installed.length > 0 ? installed : knownHarnesses, activeHarness);
      renderModelOptions(state);
      return;
    }

    case "repos": {
      renderRepoOptions(msg.repos, activeRepoRoot);
      return;
    }

    case "workstreams": {
      const matched = msg.workstreams.find((w) =>
        w.artifacts.some((a) => a.key === currentArtifact.key),
      );
      activeWorkstreamId = matched?.id;
      renderWorkstreamOptions(msg.workstreams, activeWorkstreamId);
      return;
    }

    case "pr_threads": {
      if (msg.key !== currentArtifact.key) return;
      threadsLoading = false;
      activeThreads = msg.threads;
      activeWorktree = msg.worktree;
      renderThreadsButton();
      renderWorktreeStatus();
      renderThreadsList();
      if (threadsDrawerOpen) {
        scheduleFitAndResize();
      }
      return;
    }

    case "approvals": {
      if (msg.key !== currentArtifact.key) return;
      const prevStatusById = new Map(activeApprovals.map((a) => [a.id, a.status]));
      const newlyFailed = msg.approvals.find(
        (a) =>
          a.status === "failed" &&
          Boolean(a.error) &&
          ((prevStatusById.has(a.id) && prevStatusById.get(a.id) !== "failed") ||
            approvalDecidingId === a.id),
      );
      activeApprovals = msg.approvals;
      if (
        approvalDecidingId &&
        !activeApprovals.some((a) => a.id === approvalDecidingId && a.status === "pending")
      ) {
        approvalDecidingId = undefined;
      }
      renderApprovalBar();
      if (newlyFailed?.error) {
        showBannerText(`${newlyFailed.summary}: ${newlyFailed.error}`);
      }
      return;
    }

    case "sessions":
    case "pong":
      return;
  }
}

function handleDisconnect(reason: string): void {
  clearReconnectTimer();
  setState("disconnected");

  if (/not found/i.test(reason)) {
    showHostSetupBanner();
    return;
  }

  const delayMs = RECONNECT_DELAYS_MS[reconnectAttempt];
  if (delayMs !== undefined) {
    reconnectAttempt += 1;
    const seconds = (delayMs / 1000).toFixed(delayMs % 1000 === 0 ? 0 : 1);
    showBannerText(`Connection lost. Retrying in ${seconds}s…`);
    reconnectTimer = window.setTimeout(() => {
      reconnectTimer = null;
      void connect();
    }, delayMs);
  } else {
    showBannerText(
      reason && reason !== "Native host disconnected."
        ? reason
        : "Connection lost. Click Reconnect to try again.",
    );
  }
}

const client = new NativeClient({
  onMessage: handleServerMessage,
  onDisconnect: handleDisconnect,
});

async function ensurePanelWindowId(): Promise<number | undefined> {
  if (panelWindowId !== undefined) return panelWindowId;
  try {
    const win = await chrome.windows.getCurrent();
    panelWindowId = win.id;
  } catch {
    // Fall back to currentWindow queries.
  }
  return panelWindowId;
}

async function resolveCurrentTabState(): Promise<{
  artifact: Artifact;
  context: PageContext | undefined;
}> {
  const windowId = await ensurePanelWindowId();
  const tab = await getActiveTab(windowId);
  const [context, profile] = await Promise.all([
    tab ? capturePageContext(tab) : undefined,
    companionProfile(),
  ]);
  const artifact = bindArtifact(context?.url ?? tab?.url, context?.title ?? tab?.title, profile);
  return { artifact, context };
}

async function connect(): Promise<void> {
  clearReconnectTimer();
  setState("connecting");
  hideBanner();

  const myConnectSeq = ++connectSeq;
  const mySyncSeq = ++syncSeq;
  const { artifact, context } = await resolveCurrentTabState();
  if (myConnectSeq !== connectSeq) return;
  if (mySyncSeq === syncSeq) {
    currentArtifact = artifact;
    currentContext = context;
    sessionLabelEl.textContent = currentArtifact.label;
    sessionLabelEl.title = currentArtifact.url ?? currentArtifact.label;
  }

  resetAuthorLoopState();

  const { cols, rows } = fitTerminal();
  lastSentCols = cols;
  lastSentRows = rows;

  client.connect();
  if (client.connected) {
    client.send({ type: "harnesses" });
    client.send({ type: "model_state" });
    client.send({ type: "repos" });
    client.send({ type: "workstreams" });
    client.send({
      type: "attach",
      key: currentArtifact.key,
      cols,
      rows,
      artifact: currentArtifact,
      context: currentContext,
    });
    client.send({ type: "approvals", key: currentArtifact.key });
  }
}

async function syncActiveTab(forceContextOnly = false): Promise<void> {
  const seq = ++syncSeq;
  const { artifact: nextArtifact, context: nextContext } =
    await resolveCurrentTabState();
  if (seq !== syncSeq) return;

  if (!forceContextOnly && nextArtifact.key !== currentArtifact.key) {
    const prevKey = currentArtifact.key;
    currentArtifact = nextArtifact;
    currentContext = nextContext;
    activeRepoRoot = undefined;
    activeWorkstreamId = undefined;
    closeWorkstreamCreator();
    resetAuthorLoopState();
    renderRepoOptions(knownRepos, undefined);
    renderWorkstreamOptions(knownWorkstreams, undefined);
    sessionLabelEl.textContent = currentArtifact.label;
    sessionLabelEl.title = currentArtifact.url ?? currentArtifact.label;

    if (client.connected) {
      client.send({ type: "detach", key: prevKey });
      term.reset();
      setState("connecting");
      const { cols, rows } = fitTerminal();
      lastSentCols = cols;
      lastSentRows = rows;
      client.send({
        type: "attach",
        key: currentArtifact.key,
        cols,
        rows,
        artifact: currentArtifact,
        context: currentContext,
      });
      client.send({ type: "approvals", key: currentArtifact.key });
    }
    return;
  }

  if (nextArtifact.key !== currentArtifact.key) return;

  currentArtifact = nextArtifact;
  currentContext = nextContext;
  sessionLabelEl.textContent = currentArtifact.label;

  if (client.connected && currentContext) {
    client.send({
      type: "context",
      key: currentArtifact.key,
      artifact: currentArtifact,
      context: currentContext,
    });
  }
}

function scheduleTabSync(forceContextOnly: boolean): void {
  if (!forceContextOnly) {
    pendingFullSync = true;
  }
  if (tabSyncTimer !== null) {
    window.clearTimeout(tabSyncTimer);
  }
  tabSyncTimer = window.setTimeout(() => {
    tabSyncTimer = null;
    const runContextOnly = !pendingFullSync;
    pendingFullSync = false;
    void syncActiveTab(runContextOnly);
  }, TAB_SYNC_DEBOUNCE_MS);
}

chrome.tabs.onActivated.addListener((info) => {
  if (panelWindowId === undefined || info.windowId === panelWindowId) {
    scheduleTabSync(false);
  }
});

chrome.tabs.onUpdated.addListener((_tabId, changeInfo, tab) => {
  if (!tab.active) return;
  if (panelWindowId !== undefined && tab.windowId !== panelWindowId) return;
  if (changeInfo.url || changeInfo.status === "complete" || changeInfo.title) {
    scheduleTabSync(false);
  }
});

window.addEventListener("focus", () => {
  scheduleTabSync(true);
});

// Newly granted site access makes the current page readable.
chrome.permissions.onAdded.addListener(() => {
  scheduleTabSync(true);
});

chrome.permissions.onRemoved.addListener(() => {
  // Drop the capture before anything can resend it, including one still being read.
  syncSeq++;
  if (currentContext) {
    const { url, title } = currentContext;
    currentContext = { url, title, capturedAt: Date.now() };
    if (client.connected) {
      client.send({ type: "context", key: currentArtifact.key, artifact: currentArtifact, context: currentContext });
    }
  }
  // Reads the page again if the removed access was for another site.
  scheduleTabSync(false);
});

// Enabling or disabling the companion changes the profile scope of every key.
chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName === "local" && changes[COMPANION_ENABLED_KEY]) scheduleTabSync(false);
});

initAccessBar();

function isSelectionPayload(val: unknown): val is SelectionPayload {
  return (
    val !== null &&
    typeof val === "object" &&
    "id" in val &&
    typeof val.id === "string" &&
    "artifactKey" in val &&
    typeof val.artifactKey === "string" &&
    "text" in val &&
    typeof val.text === "string" &&
    "url" in val &&
    typeof val.url === "string" &&
    "title" in val &&
    typeof val.title === "string" &&
    "createdAt" in val &&
    typeof val.createdAt === "number"
  );
}

chrome.runtime.onMessage.addListener((msg: unknown) => {
  if (
    msg &&
    typeof msg === "object" &&
    "type" in msg &&
    msg.type === "clip:send-selection" &&
    "payload" in msg &&
    isSelectionPayload(msg.payload)
  ) {
    queueSelection(msg.payload);
  }
});

chrome.storage?.onChanged?.addListener((changes, areaName) => {
  if (areaName !== "session") return;
  const next = changes[PENDING_SELECTION_KEY]?.newValue;
  if (isSelectionPayload(next)) {
    queueSelection(next);
  }
});

term.onData((data) => {
  if (!client.connected) return;
  client.send({ type: "input", key: currentArtifact.key, data });
});

workstreamSelectEl.addEventListener("change", () => {
  const val = workstreamSelectEl.value;
  workstreamSelectEl.blur();
  if (val === NEW_WORKSTREAM_VALUE) {
    wsCreateFormEl.hidden = false;
    wsInputEl.value = "";
    scheduleFitAndResize();
    wsInputEl.focus();
    return;
  }
  const target = val.length > 0 ? val : null;
  if (target === (activeWorkstreamId ?? null)) return;
  if (!client.connected) return;
  client.send({
    type: "link_workstream",
    key: currentArtifact.key,
    workstream: target,
    artifact: currentArtifact,
  });
  term.focus();
});

wsCreateFormEl.addEventListener("submit", (event) => {
  event.preventDefault();
  const name = wsInputEl.value.trim();
  if (!name || !client.connected) {
    closeWorkstreamCreator();
    return;
  }
  client.send({
    type: "link_workstream",
    key: currentArtifact.key,
    workstream: name,
    artifact: currentArtifact,
  });
  closeWorkstreamCreator();
});

wsCancelBtn.addEventListener("click", () => {
  closeWorkstreamCreator();
});

wsInputEl.addEventListener("keydown", (event) => {
  if (event.key === "Escape") {
    event.preventDefault();
    closeWorkstreamCreator();
  }
});

repoSelectEl.addEventListener("change", () => {
  const selected = repoSelectEl.value;
  const nextRepo = selected.length > 0 ? selected : null;
  if (nextRepo === (activeRepoRoot ?? null)) return;
  repoSelectEl.blur();
  if (!client.connected) return;
  const { cols, rows } = fitTerminal();
  lastSentCols = cols;
  lastSentRows = rows;
  term.reset();
  setState("connecting");
  client.send({
    type: "pin_repo",
    key: currentArtifact.key,
    repoRoot: nextRepo,
    cols,
    rows,
    harness: activeHarness,
    artifact: currentArtifact,
    context: currentContext,
  });
  term.focus();
});

harnessSelectEl.addEventListener("change", () => {
  const nextHarness = harnessSelectEl.value;
  if (!nextHarness || nextHarness === activeHarness) return;
  harnessSelectEl.blur();
  activeHarness = nextHarness;
  if (!client.connected) return;
  client.send({ type: "set_model_choice", harness: nextHarness });
  const { cols, rows } = fitTerminal();
  lastSentCols = cols;
  lastSentRows = rows;
  term.reset();
  setState("connecting");
  client.send({
    type: "restart",
    key: currentArtifact.key,
    cols,
    rows,
    harness: nextHarness,
    artifact: currentArtifact,
    context: currentContext,
  });
  term.focus();
});

modelSelectEl.addEventListener("change", () => {
  const selector = modelSelectEl.value;
  if (!selector || !selector.includes("/")) return;
  modelSelectEl.blur();
  if (!client.connected) return;
  client.send({ type: "set_model_choice", model: selector });
  term.focus();
});

restartBtn.addEventListener("click", () => {
  if (!client.connected) return;
  const { cols, rows } = fitTerminal();
  lastSentCols = cols;
  lastSentRows = rows;
  term.reset();
  setState("connecting");
  client.send({
    type: "restart",
    key: currentArtifact.key,
    cols,
    rows,
    harness: activeHarness,
    artifact: currentArtifact,
    context: currentContext,
  });
  term.focus();
});

reconnectBtn.addEventListener("click", () => {
  reconnectAttempt = 0;
  void connect();
});

threadsBtn.addEventListener("click", () => {
  if (currentArtifact.kind !== "github-pr") return;
  if (threadsDrawerOpen) {
    closeThreadsDrawer();
    return;
  }
  threadsDrawerOpen = true;
  threadsDrawerEl.hidden = false;
  renderWorktreeStatus();
  requestPrThreads();
  scheduleFitAndResize();
});

threadsRefreshBtn.addEventListener("click", () => {
  requestPrThreads();
});

threadsCloseBtn.addEventListener("click", () => {
  closeThreadsDrawer();
});

wtRemoveBtn.addEventListener("click", () => {
  if (!client.connected || wtRemoving) return;
  wtRemoving = true;
  wtRemoveBtn.disabled = true;
  const { cols, rows } = fitTerminal();
  lastSentCols = cols;
  lastSentRows = rows;
  client.send({
    type: "pr_worktree_remove",
    key: currentArtifact.key,
    cols,
    rows,
    harness: activeHarness,
    artifact: currentArtifact,
    context: currentContext,
  });
});

approveBtn.addEventListener("click", () => {
  decideCurrentApproval("approve");
});

rejectBtn.addEventListener("click", () => {
  decideCurrentApproval("reject");
});

bannerCloseBtn.addEventListener("click", () => {
  hideBanner();
});

const resizeObserver = new ResizeObserver(() => {
  scheduleFitAndResize();
});
resizeObserver.observe(terminalEl);

void connect();
