import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebglAddon } from "@xterm/addon-webgl";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import "@xterm/xterm/css/xterm.css";

const term = new Terminal({
  fontFamily: '"SF Mono", Menlo, monospace',
  fontSize: 13,
  cursorBlink: true,
  // Minimal dark theme; the real theming pass is a later roadmap item.
  theme: { background: "#0b0e14", foreground: "#c5c8c6", cursor: "#c5c8c6" },
});

const fit = new FitAddon();
term.loadAddon(fit);
term.open(document.getElementById("terminal")!);
try {
  term.loadAddon(new WebglAddon());
} catch {
  // No WebGL (e.g. headless) — xterm falls back to the canvas renderer.
}
fit.fit();

// PTY output → terminal. Payload is a raw byte array decoded by xterm.
listen<number[]>("pty://data", (e) => {
  term.write(new Uint8Array(e.payload));
});
listen("pty://exit", () => {
  term.write("\r\n\x1b[2m[process exited]\x1b[0m\r\n");
});

// Terminal input → PTY.
term.onData((data) => {
  void invoke("pty_write", { data });
});

// Keep the PTY's window size in sync with the viewport.
function sync() {
  fit.fit();
  void invoke("pty_resize", { rows: term.rows, cols: term.cols });
}
window.addEventListener("resize", sync);

// Boot the shell, then take focus.
void invoke("pty_spawn", { rows: term.rows, cols: term.cols }).then(() =>
  term.focus()
);
