/**
 * Central place for product naming and identifiers.
 */
export const APP_NAME = "clip";
export const APP_DISPLAY_NAME = "clip";
export const NATIVE_HOST_NAME = "dev.clip.host";
export const STATE_DIR_NAME = ".clip";
export const STATE_DIR_ENV = "CLIP_STATE_DIR";

/**
 * Fixed public key + derived unpacked Chrome extension ID so the native
 * messaging host manifest always authorizes this extension without manual ID lookup.
 */
export const EXTENSION_PUBLIC_KEY =
  "MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAlbPsfi0zKflAQgRCR1jeV03g2EShDcR4Tqe8sYWTIoClLGf0Z2u/lI3lqNZ2Cp1I7j7NMyjDBKY1zddfqN9Z9DXquSlaf8YUuucoOwSnO5ii0I1IRhrt5BHP/tqoW7ztHcz6mCCt71gtipjYm7b6wCdUhVQPeTUcmUgbSWaTYHvBAfhzjPea2ZoqhGbQR16coJPINmykUDCNP4zhDuuTvj8qlpIjF+gdGLIORMA+rWGBMeEIyMF8ogtQ/7Thk8q31g8ZZCVzOLnNXIE+gzHCqXvm/z+g4d8ULTatXtgvd+Q5NvAPC2E11VOlcWrqWEfOD//kdB+FN9bq/eHxhK0GPQIDAQAB";
export const EXTENSION_ID = "egbjahfhdaeflfhiebeonelbnbhkckhj";

/**
 * Chrome Web Store extension ID (assigned on first CWS upload; fill in once published).
 */
export const CWS_EXTENSION_ID = "";

export const ALLOWED_EXTENSION_IDS: readonly string[] = [
  EXTENSION_ID,
  ...(CWS_EXTENSION_ID ? [CWS_EXTENSION_ID] : []),
];

/**
 * Default session key for Step 1 before URL/artifact binding lands in Step 2.
 */
export const DEFAULT_SESSION_KEY = "scratch";

export interface HarnessPreset {
  id: string;
  label: string;
  command: string;
  args: readonly string[];
}

/**
 * Built-in harness presets. The daemon filters this list to binaries actually
 * present on the user's login-shell PATH (plus any custom entries in config.json).
 */
export const HARNESS_PRESETS: readonly HarnessPreset[] = [
  {
    id: "omp",
    label: "omp",
    command: "omp",
    args: ["--session-id", "{sessionUuid}", "--append-system-prompt", "{promptFile}"],
  },
  {
    id: "pi",
    label: "pi",
    command: "pi",
    args: ["--session-id", "{sessionId}", "--append-system-prompt", "{promptFile}"],
  },
  {
    id: "opencode",
    label: "opencode",
    command: "opencode",
    args: ["--session", "{sessionId}"],
  },
] as const;

/**
 * Default harness command: omp with durable per-session UUID (--session-id).
 */
export const DEFAULT_HARNESS = {
  name: "omp",
  command: "omp",
  args: ["--session-id", "{sessionUuid}", "--append-system-prompt", "{promptFile}"],
} as const;

export const DEFAULT_REPO_ROOTS = ["~/Desktop", "~/code", "~/work"] as const;
