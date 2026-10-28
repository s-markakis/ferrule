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
const portEl = document.getElementById("serialPort") as HTMLSelectElement;
const baudEl = document.getElementById("baud") as HTMLInputElement;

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

async function rescanPorts() {
  try {
    const ports = await invoke<string[]>("list_serial_ports");
    portEl.innerHTML = "";
    if (ports.length === 0) {
      const opt = document.createElement("option");
      opt.textContent = "(no serial ports)";
      opt.disabled = true;
      portEl.appendChild(opt);
      return;
    }
    for (const p of ports) {
      const opt = document.createElement("option");
      // Show the short device name; keep the full path as the value.
      opt.value = p;
      opt.textContent = p.replace(/^\/dev\//, "");
      portEl.appendChild(opt);
    }
  } catch (e) {
    status(`serial scan failed: ${e}`);
  }
}

async function connectSerial() {
  const path = portEl.value;
  if (!path) {
    status("no serial port selected");
    return;
  }
  const baud = parseInt(baudEl.value, 10);
  if (!Number.isInteger(baud) || baud <= 0) {
    status("invalid baud");
    return;
  }
  term.reset();
  fit.fit();
  status(`⇢ ${path.replace(/^\/dev\//, "")} @ ${baud} 8N1`);
  try {
    // 8N1, no flow control — the near-universal console default. The backend
    // accepts parity/data/stop/flow overrides for when a device needs them.
    await invoke("serial_connect", { path, baud });
    term.focus();
  } catch (e) {
    status(`error: ${e}`);
  }
}

document.getElementById("connect")!.addEventListener("click", () => void connectSsh());
document.getElementById("local")!.addEventListener("click", () => void openLocal());
document.getElementById("serial")!.addEventListener("click", () => void connectSerial());
document.getElementById("rescan")!.addEventListener("click", () => void rescanPorts());
targetEl.addEventListener("keydown", (e) => {
  if (e.key === "Enter") void connectSsh();
});
baudEl.addEventListener("keydown", (e) => {
  if (e.key === "Enter") void connectSerial();
});

// Populate serial ports, then boot into a local shell.
void rescanPorts();
void openLocal();
