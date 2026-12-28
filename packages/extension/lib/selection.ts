/** Selection handed from the background worker to the side panel. */

/** `storage.session` key holding a selection the side panel has not taken yet. */
export const PENDING_SELECTION_KEY = "clip.pendingSelection";
export const SEND_SELECTION_MESSAGE = "clip:send-selection";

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

export function isSelectionPayload(val: unknown): val is SelectionPayload {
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
