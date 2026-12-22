// Which tabs hold the two panes after one is closed. Pure, so the split rules
// are testable without xterm or the DOM.
export interface PaneState {
  active: string | null;
  secondary: string | null;
}

export function afterClose(s: { ids: string[]; closed: string } & PaneState): PaneState {
  if (!s.ids.includes(s.closed)) return { active: s.active, secondary: s.secondary };
  const rest = s.ids.filter((id) => id !== s.closed);
  let secondary = s.secondary === s.closed ? null : s.secondary;
  let active = s.active;
  if (active === s.closed) {
    // Prefer the last tab that isn't already the other pane; if the secondary is
    // all that's left it takes over and the split ends — one tab can't fill both.
    active = [...rest].reverse().find((id) => id !== secondary) ?? null;
    if (active === null && secondary !== null) {
      active = secondary;
      secondary = null;
    }
  }
  return { active, secondary };
}
