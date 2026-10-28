import type { ITheme } from "@xterm/xterm";

// Light default, dark via `body.dark` — the same mechanism the NOCTIS site uses,
// so both themes share one palette defined in styles.css.

const KEY = "ferrule-theme";

function cssVar(name: string, fallback: string): string {
  const v = getComputedStyle(document.body).getPropertyValue(name).trim();
  return v || fallback;
}

// xterm's default 16-colour ANSI palette is tuned for a dark background, so on
// the light paper theme bright/colour output washes out. This set is darkened
// for readability on #f0efe9 (ANSI red is the brand accent); "white" maps to a
// mid grey and "brightWhite" to ink so default-bright text stays visible.
const LIGHT_ANSI = {
  black: "#2b2824",
  red: "#c63d1f",
  green: "#4f7a21",
  yellow: "#9a6b16",
  blue: "#2f6db3",
  magenta: "#8a3fa6",
  cyan: "#2b8386",
  white: "#5e5a52",
  brightBlack: "#6b675f",
  brightRed: "#e4542f",
  brightGreen: "#5f9129",
  brightYellow: "#b5791f",
  brightBlue: "#3f7fc4",
  brightMagenta: "#a24fbf",
  brightCyan: "#34999b",
  brightWhite: "#0f0f0f",
};

// Build the xterm theme from the live CSS variables so the terminal matches
// whichever theme is active; re-read after a toggle.
export function termTheme(): ITheme {
  const bg = cssVar("--bg", "#0f0f0f");
  const fg = cssVar("--fg", "#f4f3ef");
  const base: ITheme = {
    background: bg,
    foreground: fg,
    cursor: fg,
    cursorAccent: bg,
    selectionBackground: cssVar("--sel", "rgba(198,61,31,0.3)"),
  };
  // Dark keeps xterm's defaults (fine on near-black); light needs the override.
  return isDark() ? base : { ...base, ...LIGHT_ANSI };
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
