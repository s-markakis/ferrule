// Small pure helpers for UI state that's easy to get wrong in DOM glue.

// After a panel/palette/dialog closes, should focus go back to the terminal?
// Only when no modal is still open and focus is nowhere useful: on <body>, or
// on an element that's no longer visible (the closed panel's own input).
export function needsRefocus(openModals: number, active: { isBody: boolean; visible: boolean } | null): boolean {
  if (openModals > 0) return false;
  return active === null || active.isBody || !active.visible;
}

// Guards async UI refreshes: only the latest request may render, so a slow,
// stale response can't overwrite a newer one (or a panel reopened elsewhere).
export function latest() {
  let gen = 0;
  return {
    begin: () => ++gen,
    isCurrent: (n: number) => n === gen,
    invalidate: () => void ++gen,
  };
}
