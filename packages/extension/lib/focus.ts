/**
 * How long a window that lost focus still counts as the user's: the Clip panel
 * takes the keyboard while the browser stays frontmost.
 */
export const FOCUS_GRACE_MS = 3_000;

/** Which of this profile's windows the user is in, fed by `windows.onFocusChanged`. */
export class WindowFocus {
  #focused: number | undefined;
  #lostAt = new Map<number, number>();
  #seen = false;

  /** Initial state for a worker that started while a window already had focus. */
  seed(windowId: number): void {
    if (!this.#seen) this.#focused = windowId;
  }

  /** `windowId` is negative (`WINDOW_ID_NONE`) when no window of this profile has focus. */
  change(windowId: number, now: number): void {
    this.#seen = true;
    if (this.#focused !== undefined && this.#focused !== windowId) this.#lostAt.set(this.#focused, now);
    this.#focused = windowId < 0 ? undefined : windowId;
    this.#lostAt.delete(windowId);
    for (const [id, at] of this.#lostAt) if (now - at > FOCUS_GRACE_MS) this.#lostAt.delete(id);
  }

  /** The focused window, then the recently left ones, newest first. */
  candidates(now: number): number[] {
    const recent = [...this.#lostAt]
      .filter(([, at]) => now - at <= FOCUS_GRACE_MS)
      .sort((a, b) => b[1] - a[1])
      .map(([id]) => id);
    return this.#focused === undefined ? recent : [this.#focused, ...recent];
  }
}
