import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

// Send a file to the device over XMODEM / XMODEM-1K / YMODEM (serial or a raw
// TCP console). The device has to be waiting to receive first — e.g. on Cisco
// ROMMON: `xmodem -c flash:image.bin`.

let progressFor: { id: string; show: (sent: number, total: number) => void } | null = null;

export function initXfer() {
  void listen<{ id: string; sent: number; total: number }>("xfer://progress", (e) => {
    if (progressFor && progressFor.id === e.payload.id) progressFor.show(e.payload.sent, e.payload.total);
  });
}

export function openXfer(tab: { id: string; title: string } | null, status: (m: string) => void) {
  if (!tab) {
    status("file send: no active session");
    return;
  }
  const modal = document.createElement("div");
  modal.className = "modal";
  const box = document.createElement("div");
  box.className = "modal-box";
  const h = document.createElement("div");
  h.className = "modal-title";
  h.textContent = `Send file → ${tab.title}`;
  const info = document.createElement("div");
  info.className = "modal-info";
  info.textContent = "Start the receive on the device first, then send. Serial or raw TCP sessions only.";
  const path = document.createElement("input");
  path.type = "text";
  path.className = "ask-input";
  path.placeholder = "local file path";
  path.spellcheck = false;
  const proto = document.createElement("select");
  proto.className = "ask-input";
  for (const [v, label] of [
    ["xmodem1k", "XMODEM-1K (CRC)"],
    ["xmodem", "XMODEM (128-byte)"],
    ["ymodem", "YMODEM"],
  ]) {
    const o = document.createElement("option");
    o.value = v;
    o.textContent = label;
    proto.appendChild(o);
  }
  const state = document.createElement("div");
  state.className = "modal-info";
  const actions = document.createElement("div");
  actions.className = "modal-actions";
  const close = document.createElement("button");
  close.textContent = "Close";
  const go = document.createElement("button");
  go.textContent = "Send";
  go.className = "primary";
  actions.append(close, go);
  box.append(h, info, path, proto, state, actions);
  modal.appendChild(box);
  document.body.appendChild(modal);
  path.addEventListener("keydown", (e) => e.stopPropagation());
  path.focus();

  let running = false;
  go.addEventListener("click", async () => {
    if (running) {
      void invoke("xfer_cancel", { id: tab.id });
      state.textContent = "cancelling…";
      return;
    }
    if (!path.value.trim()) {
      state.textContent = "enter a local file path";
      return;
    }
    running = true;
    go.textContent = "Cancel";
    state.className = "modal-info";
    state.textContent = "waiting for the device to ask for the file…";
    progressFor = {
      id: tab.id,
      show: (sent, total) => {
        state.textContent = `${Math.floor((sent / total) * 100)}%  (${sent} / ${total} bytes)`;
      },
    };
    try {
      const n = await invoke<number>("xfer_send", { id: tab.id, path: path.value.trim(), proto: proto.value });
      state.textContent = `sent ${n} bytes`;
      status(`file sent to ${tab.title} (${n} bytes)`);
    } catch (e) {
      state.className = "modal-info danger";
      state.textContent = `${e}`;
    }
    progressFor = null;
    running = false;
    go.textContent = "Send";
  });
  close.addEventListener("click", () => {
    if (running) void invoke("xfer_cancel", { id: tab.id });
    progressFor = null;
    modal.remove();
  });
}
