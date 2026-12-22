// App keyboard shortcuts. ⌘ on macOS; Ctrl+Shift elsewhere, because plain Ctrl
// combos (^D ^W ^K ^B ^F…) belong to the shell and xterm consumes them anyway.
// Matched on the physical key (`code`) so non-Latin layouts (Greek) still work.

export type Shortcut =
  | "find"
  | "zoomIn"
  | "zoomOut"
  | "zoomReset"
  | "palette"
  | "newTab"
  | "closeTab"
  | "sidebar"
  | "split"
  | "cyclePane"
  | "promptUp"
  | "promptDown"
  | `tab${1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9}`;

const BY_CODE: Record<string, Shortcut> = {
  KeyF: "find",
  Equal: "zoomIn",
  NumpadAdd: "zoomIn",
  Minus: "zoomOut",
  NumpadSubtract: "zoomOut",
  Digit0: "zoomReset",
  KeyK: "palette",
  KeyT: "newTab",
  KeyW: "closeTab",
  KeyB: "sidebar",
  KeyD: "split",
  Enter: "cyclePane",
  ArrowUp: "promptUp",
  ArrowDown: "promptDown",
};
for (let i = 1; i <= 9; i++) BY_CODE[`Digit${i}`] = `tab${i}` as Shortcut;

export interface KeyLike {
  code: string;
  metaKey: boolean;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
}

export function shortcutFor(e: KeyLike, mac: boolean): Shortcut | null {
  if (e.altKey) return null;
  const ours = mac ? e.metaKey && !e.ctrlKey : e.ctrlKey && e.shiftKey && !e.metaKey;
  return ours ? BY_CODE[e.code] ?? null : null;
}

export const IS_MAC = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);

// The close button of a panel modal, by the `<x>Modal` → `<x>Close` id
// convention. The palette and paste-guard handle Escape themselves.
export function modalCloseId(modalId: string): string | null {
  const m = /^(\w+)Modal$/.exec(modalId);
  if (!m || m[1] === "pal" || m[1] === "paste") return null;
  return `${m[1]}Close`;
}
