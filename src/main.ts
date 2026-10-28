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

const statusEl = document.getElementById("status") as HTMLSpanElement;
const targetEl = document.getElementById("target") as HTMLInputElement;
const legacyEl = document.getElementById("legacy") as HTMLInputElement;

function status(msg: string) {
  statusEl.textContent = msg;
}

// Transport output → terminal. Payload is a raw byte array decoded by xterm.
listen<number[]>("pty://data", (e) => term.write(new Uint8Array(e.payload)));
listen("pty://exit", () => term.write("\r\n\x1b[2m[session closed]\x1b[0m\r\n"));

// Terminal input → transport.
term.onData((data) => void invoke("pty_write", { data }));

// Keep the transport's window size in sync with the viewport.
function sync() {
  fit.fit();
  void invoke("pty_resize", { rows: term.rows, cols: term.cols });
}
window.addEventListener("resize", sync);

// Parse "user@host:port"; user and port are optional.
function parseTarget(raw: string): { host: string; user?: string; port?: number } {
  let s = raw.trim();
  let user: string | undefined;
  const at = s.lastIndexOf("@");
  if (at >= 0) {
    user = s.slice(0, at);
    s = s.slice(at + 1);
  }
  let port: number | undefined;
  const colon = s.lastIndexOf(":");
  if (colon >= 0) {
    const p = Number(s.slice(colon + 1));
    if (Number.isInteger(p) && p > 0 && p < 65536) {
      port = p;
      s = s.slice(0, colon);
    }
  }
  return { host: s, user, port };
}

async function connectSsh() {
  const { host, user, port } = parseTarget(targetEl.value);
  if (!host) {
    status("enter user@host");
    return;
  }
  term.reset();
  fit.fit();
  status(
    `→ ${user ? user + "@" : ""}${host}${port ? ":" + port : ""}${
      legacyEl.checked ? " (legacy)" : ""
    }`
  );
  try {
    await invoke("ssh_connect", {
      host,
      user,
      port,
      legacy: legacyEl.checked,
      rows: term.rows,
      cols: term.cols,
    });
    term.focus();
  } catch (e) {
    status(`error: ${e}`);
  }
}

async function openLocal() {
  term.reset();
  fit.fit();
  status("local shell");
  await invoke("pty_spawn", { rows: term.rows, cols: term.cols });
  term.focus();
}

document.getElementById("connect")!.addEventListener("click", () => void connectSsh());
document.getElementById("local")!.addEventListener("click", () => void openLocal());
targetEl.addEventListener("keydown", (e) => {
  if (e.key === "Enter") void connectSsh();
});

// Boot into a local shell.
void openLocal();
