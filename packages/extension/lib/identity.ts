/** Which item a page is, for the side panel and the companion. */
import { parseScopedArtifact, type Artifact, type PageCapture, type PageContext } from "@clip/shared";

/** Keyed by the scoped key, so Jira sites and Chrome profiles never share a session. */
export function bindArtifact(url: string | undefined, title: string | undefined, profile: string | undefined): Artifact {
  const artifact = parseScopedArtifact(url, title, { scope: { profile } });
  return { ...artifact, key: artifact.scopedKey ?? artifact.key };
}

/** The extractor's URL and title name the item on screen, which the tab's may not. */
export function toPageContext(capture: PageCapture, capturedAt: number): PageContext {
  const { url, title = "", selection, text } = capture;
  return { url, title, selection, text, capturedAt };
}

/** Same origin, path (ignoring one trailing slash), query and fragment. */
export function samePage(a: string, b: string): boolean {
  const left = new URL(a);
  const right = new URL(b);
  return (
    left.origin === right.origin &&
    left.pathname.replace(/\/$/, "") === right.pathname.replace(/\/$/, "") &&
    left.search === right.search &&
    left.hash === right.hash
  );
}
