import { invoke } from "@tauri-apps/api/core";
import type { Device } from "./detect";

interface Snippet {
  name: string;
  device?: string; // "cisco" | "mikrotik" | "linux" | undefined (any)
  body: string;
}

let snippets: Snippet[] = [];
let sendFn: (text: string) => void = () => {};
let deviceFn: () => Device = () => "unknown";

const $ = (id: string) => document.getElementById(id)!;

function status(msg: string) {
  $("snipStatus").textContent = msg;
}

// Map a detected device to the snippet's device bucket (config mode → cisco).
function bucket(d: Device): string {
  if (d === "cisco" || d === "cisco-config") return "cisco";
  if (d === "mikrotik") return "mikrotik";
  if (d === "linux") return "linux";
  return "";
}

async function load() {
  try {
    snippets = await invoke<Snippet[]>("snippets_load");
  } catch (e) {
    status(`load failed: ${e}`);
    snippets = [];
  }
  render();
}

async function persist() {
  try {
    await invoke("snippets_save", { snippets });
  } catch (e) {
    status(`save failed: ${e}`);
  }
}

function render() {
  const list = $("snipList");
  list.innerHTML = "";
  const filter = ($("snipFilter") as HTMLInputElement).checked;
  const dev = bucket(deviceFn());
  const shown = snippets.filter((s) => !filter || !s.device || s.device === dev);

  if (shown.length === 0) {
    const e = document.createElement("div");
    e.className = "tree-empty";
    e.textContent = snippets.length ? "no snippets for this device" : "no snippets yet";
    list.appendChild(e);
    return;
  }

  for (const s of shown) {
    const row = document.createElement("div");
    row.className = "snip-row";

    const name = document.createElement("span");
    name.className = "snip-name";
    name.textContent = s.name;
    if (s.device) {
      const tag = document.createElement("span");
      tag.className = "snip-tag";
      tag.textContent = s.device;
      name.appendChild(tag);
    }

    const send = document.createElement("button");
    send.className = "snip-send";
    send.textContent = "▶";
    send.title = "send to the active tab";
    send.addEventListener("click", () => {
      // Trailing newline so the last line executes; the paste path converts
      // newlines to CR and applies the guard for multi-line bodies.
      sendFn(s.body.endsWith("\n") ? s.body : s.body + "\n");
      status(`sent ${s.name}`);
    });

    const del = document.createElement("button");
    del.className = "snip-del";
    del.textContent = "×";
    del.title = "delete";
    del.addEventListener("click", () => {
      snippets = snippets.filter((x) => x !== s);
      render();
      void persist();
    });

    row.appendChild(name);
    row.appendChild(send);
    row.appendChild(del);
    list.appendChild(row);
  }
}

function add() {
  const nameEl = $("snipName") as HTMLInputElement;
  const bodyEl = $("snipBody") as HTMLTextAreaElement;
  const device = ($("snipDevice") as HTMLSelectElement).value || undefined;
  const name = nameEl.value.trim();
  if (!name || !bodyEl.value.trim()) {
    status("name and commands required");
    return;
  }
  snippets.push({ name, device, body: bodyEl.value });
  nameEl.value = "";
  bodyEl.value = "";
  render();
  void persist();
  status(`added ${name}`);
}

export function openSnippets() {
  $("snipModal").classList.remove("hidden");
  render();
}

function close() {
  $("snipModal").classList.add("hidden");
}

export function initSnippets(send: (text: string) => void, getDevice: () => Device) {
  sendFn = send;
  deviceFn = getDevice;
  $("snipClose").addEventListener("click", close);
  $("snipSave").addEventListener("click", add);
  ($("snipFilter") as HTMLInputElement).addEventListener("change", render);
  void load();
}
