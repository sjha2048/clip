import { defineConfig } from "wxt";
import { APP_DISPLAY_NAME, EXTENSION_PUBLIC_KEY } from "@clip/shared";

const isCwsBuild = process.env.CLIP_CWS === "1";

export default defineConfig({
  manifestVersion: 3,
  manifest: {
    name: APP_DISPLAY_NAME,
    description: "Artifact-bound coding agent harness in Chrome's side panel.",
    ...(isCwsBuild ? {} : { key: EXTENSION_PUBLIC_KEY }),
    permissions: ["sidePanel", "nativeMessaging", "tabs", "scripting", "contextMenus", "storage", "activeTab"],
    optional_host_permissions: ["http://*/*", "https://*/*"],
    action: {
      default_title: "Open clip",
    },
    commands: {
      "send-selection-to-clip": {
        suggested_key: {
          default: "Ctrl+Shift+L",
          mac: "Command+Shift+L",
        },
        description: "Send selected text to clip",
      },
    },
    icons: {
      16: "icon/16.png",
      32: "icon/32.png",
      48: "icon/48.png",
      128: "icon/128.png",
    },
  },
});
