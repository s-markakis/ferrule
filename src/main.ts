import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import "@xterm/xterm/css/xterm.css";
import { SessionManager } from "./manager";
import type { SavedSession } from "./types";
import { savedToSpec, specToSaved, sshKey } from "./types";
import { toggleHighlight } from "./highlight";

const termsEl = document.getElementById("terms")!;
const tabsEl = document.getElementById("tabs")!;
const statusEl = document.getElementById("status") as HTMLSpanElement;
const targetEl = document.getElementById("target") as HTMLInputElement;
const legacyEl = document.getElementById("legacy") as HTMLInputElement;
const portEl = document.getElementById("serialPort") as HTMLSelectElement;
const baudEl = document.getElementById("baud") as HTMLInputElement;
const treeEl = document.getElementById("tree")!;
const folderEl = document.getElementById("folder") as HTMLInputElement;
const vaultPassEl = document.getElementById("vaultPass") as HTMLInputElement;
const vaultBtn = document.getElementById("vaultBtn") as HTMLButtonElement;
const vaultStateEl = document.getElementById("vaultState") as HTMLDivElement;
const credPassEl = document.getElementById("credPass") as HTMLInputElement;
const credSetBtn = document.getElementById("credSet") as HTMLButtonElement;

function status(msg: string) {
  statusEl.textContent = msg;
}

const mgr = new SessionManager(termsEl, tabsEl, (s) => {
  status(s ? s.title : "no session");
  // Keep the log toggle in sync with the newly-active tab.
  document.getElementById("log")?.classList.toggle("active", !!s && mgr.isLogging(s.id));
});

// Backend output routed to the tab that owns it.
listen<{ id: string; data: number[] }>("pty://data", (e) =>
  mgr.route(e.payload.id, new Uint8Array(e.payload.data))
);
listen<{ id: string }>("pty://exit", (e) => mgr.markClosed(e.payload.id));

window.addEventListener("resize", () => mgr.fitActive());

// --- connect bar -> new tabs ---------------------------------------------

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

function connectSsh() {
  const { host, user, port } = parseTarget(targetEl.value);
  if (!host) {
    status("enter user@host");
    return;
  }
  void mgr.open({ kind: "ssh", host, user, port, legacy: legacyEl.checked });
}

function openLocal() {
  void mgr.open({ kind: "local" });
}

function connectSerial() {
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
  void mgr.open({ kind: "serial", path, baud });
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
      opt.value = p;
      opt.textContent = p.replace(/^\/dev\//, "");
      portEl.appendChild(opt);
    }
  } catch (e) {
    status(`serial scan failed: ${e}`);
  }
}

// --- saved-session tree ---------------------------------------------------

let saved: SavedSession[] = [];

async function loadTree() {
  try {
    saved = await invoke<SavedSession[]>("sessions_load");
  } catch (e) {
    status(`load failed: ${e}`);
    saved = [];
  }
  renderTree();
}

async function persist() {
  try {
    await invoke("sessions_save", { sessions: saved });
  } catch (e) {
    status(`save failed: ${e}`);
  }
}

function renderTree() {
  treeEl.innerHTML = "";
  if (saved.length === 0) {
    const empty = document.createElement("div");
    empty.className = "tree-empty";
    empty.textContent = "no saved sessions";
    treeEl.appendChild(empty);
    return;
  }

  // One level of grouping: ungrouped ("") first, then folders alphabetically.
  const groups = new Map<string, SavedSession[]>();
  for (const s of saved) {
    const key = s.folder ?? "";
    (groups.get(key) ?? groups.set(key, []).get(key)!).push(s);
  }
  const keys = [...groups.keys()].sort();

  for (const key of keys) {
    if (key) {
      const h = document.createElement("div");
      h.className = "folder";
      h.textContent = key;
      treeEl.appendChild(h);
    }
    for (const s of groups.get(key)!) {
      const row = document.createElement("div");
      row.className = "leaf kind-" + s.kind;

      const label = document.createElement("span");
      label.className = "leaf-label";
      label.textContent = s.name;
      label.title = s.kind;
      label.addEventListener("click", () => void mgr.open(savedToSpec(s)));

      const del = document.createElement("button");
      del.className = "leaf-del";
      del.textContent = "×";
      del.title = "remove from tree";
      del.addEventListener("click", (e) => {
        e.stopPropagation();
        saved = saved.filter((x) => x !== s);
        renderTree();
        void persist();
      });

      row.appendChild(label);
      row.appendChild(del);
      treeEl.appendChild(row);
    }
  }
}

function saveActive() {
  const s = mgr.active;
  if (!s) {
    status("no active session to save");
    return;
  }
  const folder = folderEl.value.trim() || undefined;
  const entry = specToSaved(s.spec, s.title, folder);
  saved.push(entry);
  renderTree();
  void persist();
  status(`saved ${entry.name}${folder ? " / " + folder : ""}`);
}

// --- credential vault -----------------------------------------------------

interface VaultStatus {
  exists: boolean;
  unlocked: boolean;
  count: number;
}

async function refreshVault() {
  let st: VaultStatus;
  try {
    st = await invoke<VaultStatus>("vault_status");
  } catch (e) {
    vaultStateEl.textContent = `vault error: ${e}`;
    return;
  }
  if (st.unlocked) {
    vaultBtn.textContent = "lock";
    vaultStateEl.textContent = `unlocked · ${st.count} credential${st.count === 1 ? "" : "s"}`;
  } else {
    vaultBtn.textContent = st.exists ? "unlock" : "create";
    vaultStateEl.textContent = st.exists ? "locked" : "no vault — set a passphrase to create";
  }
  credPassEl.disabled = !st.unlocked;
  credSetBtn.disabled = !st.unlocked;
}

async function vaultButton() {
  const st = await invoke<VaultStatus>("vault_status");
  if (st.unlocked) {
    await invoke("vault_lock");
    vaultPassEl.value = "";
    await refreshVault();
    return;
  }
  const pass = vaultPassEl.value;
  if (!pass) {
    vaultStateEl.textContent = "enter a passphrase";
    return;
  }
  try {
    await invoke(st.exists ? "vault_unlock" : "vault_init", { passphrase: pass });
    vaultPassEl.value = "";
    await refreshVault();
  } catch (e) {
    vaultStateEl.textContent = `${e}`;
  }
}

async function setCred() {
  const s = mgr.active;
  const key = s ? sshKey(s.spec) : null;
  if (!key) {
    vaultStateEl.textContent = "active tab is not an SSH session";
    return;
  }
  if (!credPassEl.value) {
    vaultStateEl.textContent = "enter a password";
    return;
  }
  try {
    await invoke("vault_set", { id: key, secret: credPassEl.value });
    credPassEl.value = "";
    await refreshVault();
    vaultStateEl.textContent = `stored password for ${key}`;
  } catch (e) {
    vaultStateEl.textContent = `${e}`;
  }
}

// --- wiring ---------------------------------------------------------------

document.getElementById("connect")!.addEventListener("click", connectSsh);
document.getElementById("local")!.addEventListener("click", openLocal);
document.getElementById("serial")!.addEventListener("click", connectSerial);
document.getElementById("rescan")!.addEventListener("click", () => void rescanPorts());
document.getElementById("save")!.addEventListener("click", saveActive);
vaultBtn.addEventListener("click", () => void vaultButton());
credSetBtn.addEventListener("click", () => void setCred());
const castBtn = document.getElementById("cast") as HTMLButtonElement;
castBtn.addEventListener("click", () => {
  const on = mgr.toggleBroadcast();
  castBtn.classList.toggle("active", on);
  status(on ? "broadcast ON — typing goes to selected tabs" : "broadcast off");
});
const logBtn = document.getElementById("log") as HTMLButtonElement;
logBtn.addEventListener("click", async () => {
  const msg = await mgr.toggleLog();
  logBtn.classList.toggle("active", msg.startsWith("logging →"));
  status(msg);
});
const hlBtn = document.getElementById("hl") as HTMLButtonElement;
hlBtn.addEventListener("click", () => {
  const on = toggleHighlight();
  hlBtn.classList.toggle("active", on);
  status(on ? "keyword highlighting on" : "keyword highlighting off");
});
targetEl.addEventListener("keydown", (e) => {
  if (e.key === "Enter") connectSsh();
});
baudEl.addEventListener("keydown", (e) => {
  if (e.key === "Enter") connectSerial();
});
vaultPassEl.addEventListener("keydown", (e) => {
  if (e.key === "Enter") void vaultButton();
});
credPassEl.addEventListener("keydown", (e) => {
  if (e.key === "Enter") void setCred();
});

// Boot: list ports, load the tree, check the vault, open a first local shell.
void rescanPorts();
void loadTree();
void refreshVault();
openLocal();
