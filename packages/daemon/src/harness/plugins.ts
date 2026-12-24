import fs from "node:fs";
import path from "node:path";

export interface HarnessPluginPaths {
  opencodeConfigPath: string;
  opencodePluginDir: string;
  ompExtensionPath: string;
  piExtensionPath: string;
}

const REPORT_HELPER = String.raw`
function clipReport(payload) {
  try {
    const socketPath = process.env.CLIP_SOCKET_PATH;
    const taskId = process.env.CLIP_TASK_ID;
    const nonce = process.env.CLIP_SPAWN_NONCE;
    if (!socketPath || !taskId || !nonce) return;
    const message = JSON.stringify(Object.assign({ type: "pty_event", taskId: taskId, nonce: nonce }, payload)) + "\n";
    const socket = net.createConnection(socketPath);
    socket.on("error", function () {});
    socket.on("connect", function () {
      try { socket.end(message); } catch (e) {}
    });
    try { socket.unref(); } catch (e) {}
    const timer = setTimeout(function () {
      try { socket.destroy(); } catch (e) {}
    }, 500);
    if (timer && typeof timer.unref === "function") timer.unref();
    socket.on("close", function () { clearTimeout(timer); });
  } catch (e) {}
}
`;

export const OPENCODE_PLUGIN_SERVER = String.raw`import net from "node:net";
${REPORT_HELPER}
function clipHandleEvent(event) {
  try {
    if (!event || typeof event !== "object") return;
    const type = event.type;
    const data = event.data || {};
    if (type === "session.created") {
      if (typeof data.sessionID === "string" && data.sessionID.length > 0) {
        clipReport({
          event: "session_created",
          sessionId: data.sessionID,
          parentId: typeof data.parentID === "string" && data.parentID.length > 0 ? data.parentID : undefined,
        });
      }
    } else if (type === "session.execution.started" || type === "session.retry.scheduled") {
      clipReport({ event: "working", sessionId: data.sessionID });
    } else if (type === "session.execution.succeeded") {
      clipReport({ event: "finished", sessionId: data.sessionID });
    } else if (type === "session.execution.failed") {
      clipReport({ event: "failed", sessionId: data.sessionID });
    } else if (type === "session.execution.interrupted") {
      clipReport({ event: "interrupted", sessionId: data.sessionID });
    } else if (type === "permission.asked") {
      if (typeof data.id === "string" && data.id.length > 0) {
        clipReport({ event: "permission", requestId: data.id, sessionId: data.sessionID });
      }
    } else if (type === "permission.replied") {
      if (typeof data.requestID === "string" && data.requestID.length > 0) {
        clipReport({ event: "resolved", requestId: data.requestID, sessionId: data.sessionID });
      }
    } else if (type === "form.created") {
      const form = data.form || {};
      const metadata = form.metadata || {};
      if (metadata.kind === "question" && typeof form.id === "string" && form.id.length > 0) {
        clipReport({ event: "question", requestId: form.id, sessionId: form.sessionID });
      }
    } else if (type === "form.replied" || type === "form.cancelled") {
      if (typeof data.id === "string" && data.id.length > 0) {
        clipReport({ event: "resolved", requestId: data.id, sessionId: data.sessionID });
      }
    }
  } catch (e) {}
}
export default {
  id: "clip-opencode-lifecycle",
  async setup(ctx) {
    try {
      const controller = new AbortController();
      void (async function () {
        try {
          for await (const event of ctx.event.subscribe({ signal: controller.signal })) {
            clipHandleEvent(event);
          }
        } catch (e) {}
      })();
      return function () { try { controller.abort(); } catch (e) {} };
    } catch (e) {
      return undefined;
    }
  },
};
`;

export const OMP_EXTENSION_SOURCE = String.raw`import net from "node:net";
${REPORT_HELPER}
function clipLastAssistantStop(messages) {
  try {
    if (!Array.isArray(messages)) return "";
    for (let i = messages.length - 1; i >= 0; i--) {
      const message = messages[i];
      if (message && message.role === "assistant") return typeof message.stopReason === "string" ? message.stopReason : "";
    }
  } catch (e) {}
  return "";
}
export default function (pi) {
  function isMainAgent(ctx) {
    try {
      if (!ctx || !ctx.agent) return true;
      return ctx.agent.kind === undefined || ctx.agent.kind === "main";
    } catch (e) {
      return true;
    }
  }
  try {
    pi.on("agent_start", function (event, ctx) {
      if (!isMainAgent(ctx)) return;
      clipReport({ event: "working" });
    });
    pi.on("tool_approval_requested", function (event) {
      if (event && typeof event.approvalId === "string" && event.approvalId.length > 0) {
        clipReport({ event: "permission", requestId: event.approvalId });
      }
    });
    pi.on("tool_approval_resolved", function (event) {
      if (event && typeof event.approvalId === "string" && event.approvalId.length > 0) {
        clipReport({ event: "resolved", requestId: event.approvalId });
      }
    });
    pi.on("tool_execution_start", function (event) {
      if (event && event.toolName === "ask" && typeof event.toolCallId === "string" && event.toolCallId.length > 0) {
        clipReport({ event: "question", requestId: event.toolCallId });
      }
    });
    pi.on("tool_execution_end", function (event) {
      if (event && event.toolName === "ask" && typeof event.toolCallId === "string" && event.toolCallId.length > 0) {
        clipReport({ event: "resolved", requestId: event.toolCallId });
      }
    });
    pi.on("auto_retry_end", function (event, ctx) {
      if (!isMainAgent(ctx)) return;
      if (event && event.success === false) clipReport({ event: "failed" });
      else if (event && event.success === true) clipReport({ event: "working" });
    });
    pi.on("agent_end", function (event, ctx) {
      try {
        if (!isMainAgent(ctx)) return;
        const e = event || {};
        if (e.willContinue || e.awaitingAsyncWork) {
          clipReport({ event: "working" });
          return;
        }
        const stop = clipLastAssistantStop(e.messages);
        if (stop === "error") clipReport({ event: "failed" });
        else if (stop === "aborted") clipReport({ event: "interrupted" });
        else clipReport({ event: "finished" });
      } catch (err) {}
    });
  } catch (e) {}
}
`;

export const PI_EXTENSION_SOURCE = String.raw`import net from "node:net";
${REPORT_HELPER}
export default function (pi) {
  let lastOutcome = "";
  let promptCounter = 0;
  const prompts = [];
  try {
    pi.on("agent_start", function () {
      lastOutcome = "";
      clipReport({ event: "working" });
    });
    pi.on("agent_before_settle", function (event) {
      try {
        lastOutcome = event && typeof event.outcome === "string" ? event.outcome : "";
      } catch (e) {}
    });
    pi.on("agent_settled", function (event) {
      try {
        const aborted = Boolean(event && event.aborted);
        if (aborted || lastOutcome === "aborted") clipReport({ event: "interrupted" });
        else if (lastOutcome === "error") clipReport({ event: "failed" });
        else clipReport({ event: "finished" });
      } catch (e) {}
      lastOutcome = "";
    });
    pi.on("ui_prompt_start", function (event) {
      try {
        promptCounter += 1;
        const id = "pi-prompt-" + process.pid + "-" + promptCounter;
        const kind = event && event.kind === "confirm" ? "permission" : "question";
        prompts.push(id);
        clipReport({ event: kind, requestId: id });
      } catch (e) {}
    });
    pi.on("ui_prompt_end", function () {
      try {
        const id = prompts.pop();
        if (id) clipReport({ event: "resolved", requestId: id });
      } catch (e) {}
    });
  } catch (e) {}
}
`;

const OPENCODE_PLUGIN_PACKAGE_JSON = `${JSON.stringify(
  {
    name: "clip-opencode-lifecycle",
    version: "1.0.0",
    type: "module",
    exports: { "./server": "./server.js" },
  },
  null,
  2,
)}\n`;

interface CachedPluginPaths extends HarnessPluginPaths {
  files: Array<{ path: string; content: string }>;
}

const cache = new Map<string, CachedPluginPaths>();

function writeIfChanged(file: string, content: string): void {
  try {
    if (fs.readFileSync(file, "utf8") === content) return;
  } catch {
    // Missing or unreadable.
  }
  fs.writeFileSync(file, content, { encoding: "utf8", mode: 0o600 });
}

export function ensureHarnessPlugins(stateDir: string): HarnessPluginPaths {
  const root = path.resolve(stateDir, "harness-plugins");
  const opencodeRoot = path.join(root, "opencode");
  const opencodePluginDir = path.join(opencodeRoot, "plugin");
  const opencodeConfigPath = path.join(opencodeRoot, "clip-opencode.json");
  const ompExtensionPath = path.join(root, "clip-omp-extension.js");
  const piExtensionPath = path.join(root, "clip-pi-extension.js");

  let cached = cache.get(root);
  if (cached && cached.files.every((file) => fs.existsSync(file.path))) {
    return cached;
  }

  const opencodeConfig = `${JSON.stringify(
    {
      $schema: "https://opencode.ai/config.json",
      plugins: [opencodePluginDir],
    },
    null,
    2,
  )}\n`;
  const files = [
    { path: path.join(opencodePluginDir, "package.json"), content: OPENCODE_PLUGIN_PACKAGE_JSON },
    { path: path.join(opencodePluginDir, "server.js"), content: OPENCODE_PLUGIN_SERVER },
    { path: opencodeConfigPath, content: opencodeConfig },
    { path: ompExtensionPath, content: OMP_EXTENSION_SOURCE },
    { path: piExtensionPath, content: PI_EXTENSION_SOURCE },
  ];

  fs.mkdirSync(opencodePluginDir, { recursive: true, mode: 0o700 });
  for (const file of files) {
    fs.mkdirSync(path.dirname(file.path), { recursive: true, mode: 0o700 });
    writeIfChanged(file.path, file.content);
  }

  cached = { opencodeConfigPath, opencodePluginDir, ompExtensionPath, piExtensionPath, files };
  cache.set(root, cached);
  return {
    opencodeConfigPath,
    opencodePluginDir,
    ompExtensionPath,
    piExtensionPath,
  };
}
