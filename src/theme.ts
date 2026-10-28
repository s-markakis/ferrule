import type { ITheme } from "@xterm/xterm";

// Light default, dark via `body.dark` — the same mechanism the NOCTIS site uses,
// so both themes share one palette defined in styles.css.

const KEY = "ferrule-theme";

function cssVar(name: string, fallback: string): string {
  const v = getComputedStyle(document.body).getPropertyValue(name).trim();
  return v || fallback;
}

// Build the xterm theme from the live CSS variables so the terminal matches
// whichever theme is active; re-read after a toggle.
export function termTheme(): ITheme {
  const bg = cssVar("--bg", "#0f0f0f");
  const fg = cssVar("--fg", "#f4f3ef");
  return {
    background: bg,
    foreground: fg,
    cursor: fg,
    cursorAccent: bg,
    selectionBackground: cssVar("--sel", "rgba(198,61,31,0.3)"),
  };
}

export function isDark(): boolean {
  return document.body.classList.contains("dark");
}

export function setTheme(dark: boolean) {
  document.body.classList.toggle("dark", dark);
  try {
    localStorage.setItem(KEY, dark ? "dark" : "light");
  } catch {
    /* storage may be unavailable */
  }
}

// Saved choice wins; otherwise follow the OS; otherwise dark (it's a terminal).
export function initialDark(): boolean {
  try {
    const saved = localStorage.getItem(KEY);
    if (saved) return saved === "dark";
  } catch {
    /* ignore */
  }
  try {
    return window.matchMedia("(prefers-color-scheme: dark)").matches;
  } catch {
    return true;
  }
}
