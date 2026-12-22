import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import "@xterm/xterm/css/xterm.css";
import { SessionManager } from "./manager";
import type { PasteRequest } from "./manager";
import type { Session } from "./session";
import type { SavedSession } from "./types";
import { savedToSpec, specToSaved, sshKey, parseConnect, parseFraming, enableKey } from "./types";
import type { Flow } from "./types";
import { lockReason, TICK_MS } from "./idle";
import { askText } from "./ask";
import { initChangeWindow, captureBefore, captureAfter } from "./changewin";
import { initXfer, openXfer } from "./xfer";
import { groupSessions, sessionsUnder, mergeImported } from "./tree";
import { toggleHighlight } from "./highlight";
import { deviceLabel, isNetworkDevice } from "./detect";
import { initSftp, openSftp } from "./sftp";
import { initSnippets, openSnippets } from "./snippets";
import { initMacros, openMacros } from "./macros";
import { initTriggers, openTriggers, runLine } from "./triggers";
import { initEvidence, openEvidence } from "./evidence";
import { initTunnels, openTunnels } from "./tunnels";
import { initConfigs, openConfigs } from "./configs";
import type { Env } from "./types";
import { initBridge, openBridge } from "./bridge";
import { initCopilot, openCopilot } from "./copilot";
import type { Workspace } from "./manager";
import type { PaletteCommand } from "./palette";
import { initPalette, openPalette } from "./palette";
import { initialDark, setTheme } from "./theme";
import { b64ToBytes } from "./wire";
import type { ExitInfo } from "./wire";
import { initAgent, agentCommands, agentMode } from "./agent";
import { currentFontSize, setGlobalFontSize } from "./session";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { shortcutFor, modalCloseId, IS_MAC } from "./keys";
import { needsRefocus } from "./focus";

// Set the theme class before any terminal is created, so the first xterm reads
// the right palette from CSS.
setTheme(initialDark());

const termsEl = document.getElementById("terms")!;
const tabsEl = document.getElementById("tabs")!;
const statusEl = document.getElementById("sbMsg") as HTMLSpanElement;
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

// --- paste-guard modal ----------------------------------------------------

const pasteModal = document.getElementById("pasteModal")!;
const pasteInfoEl = document.getElementById("pasteInfo")!;
const pastePreviewEl = document.getElementById("pastePreview")!;
const pasteSendBtn = document.getElementById("pasteSend") as HTMLButtonElement;
const pasteCancelBtn = document.getElementById("pasteCancel") as HTMLButtonElement;
let pendingPaste: (() => void) | null = null;

function requestPaste(req: PasteRequest) {
  pendingPaste = req.commit;
  const tgt = req.targetCount > 1 ? `⚠ ${req.targetCount} sessions (broadcast)` : "1 session";
  const dev = req.device !== "unknown" ? ` · ${deviceLabel(req.device)}` : "";
  pasteInfoEl.textContent = `${req.lineCount} lines → ${tgt}${dev}`;
  pasteInfoEl.className =
    "modal-info" + (req.targetCount > 1 || req.device === "cisco-config" ? " danger" : "");
  const lines = req.text.split("\n");
  pastePreviewEl.textContent =
    lines.slice(0, 14).join("\n") +
    (lines.length > 14 ? `\n… (+${lines.length - 14} more lines)` : "");
  pasteModal.classList.remove("hidden");
}

function closePaste() {
  pasteModal.classList.add("hidden");
  pendingPaste = null;
}

pasteSendBtn.addEventListener("click", () => {
  const commit = pendingPaste;
  closePaste();
  commit?.();
});
pasteCancelBtn.addEventListener("click", closePaste);

// --- live-device banner ---------------------------------------------------

function updateBanner(s: Session | null) {
  const banner = document.getElementById("banner")!;
  if (s && isNetworkDevice(s.device)) {
    banner.textContent = `live device · ${deviceLabel(s.device)}`;
    banner.className = "banner show" + (s.device === "cisco-config" ? " danger" : "");
  } else {
    banner.className = "banner";
    banner.textContent = "";
  }
}

const mgr = new SessionManager(
  termsEl,
  tabsEl,
  (s) => {
    status(s ? s.title : "no session");
    // Keep the log toggle + banner in sync with the newly-active tab.
    document.getElementById("log")?.classList.toggle("active", !!s && mgr.isLogging(s.id));
    document.getElementById("rec")?.classList.toggle("active", !!s && mgr.isRecording(s.id));
    updateBanner(s);
    updateInfo();
    void getCurrentWindow().setTitle(s ? `ferrule — ${s.title}` : "ferrule");
  },
  requestPaste
);

// Backend output routed to the tab that owns it.
listen<{ id: string; b64: string }>("pty://data", (e) =>
  mgr.route(e.payload.id, b64ToBytes(e.payload.b64))
);
listen<{ id: string } & ExitInfo>("pty://exit", (e) => {
  mgr.markClosed(e.payload.id, { code: e.payload.code ?? null, auth_failed: !!e.payload.auth_failed });
  updateInfo();
});

window.addEventListener("resize", () => mgr.fitActive());

// --- connect bar -> new tabs ---------------------------------------------

const jumpEl = document.getElementById("jump") as HTMLInputElement;

const framingEl = document.getElementById("framing") as HTMLInputElement;
const flowEl = document.getElementById("flow") as HTMLSelectElement;
const treeFilterEl = document.getElementById("treeFilter") as HTMLInputElement;

// SSH by default; telnet://… or tcp://… in the target opens a TCP session.
function connectSsh() {
  const spec = parseConnect(targetEl.value, legacyEl.checked, jumpEl.value.trim() || undefined);
  if (!spec) {
    status("enter user@host, telnet://host[:port] or tcp://host:port");
    return;
  }
  if (spec.kind === "tcp" && spec.telnet) status("telnet is cleartext — credentials cross the network readable");
  void mgr.open(spec);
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
  const framing = framingEl.value.trim().toUpperCase() || "8N1";
  if (!parseFraming(framing)) {
    status("invalid framing — use e.g. 8N1, 7E1, 8N2");
    return;
  }
  void mgr.open({ kind: "serial", path, baud, framing, flow: flowEl.value as Flow });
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

async function openSaved(s: SavedSession) {
  await mgr.open(savedToSpec(s), undefined, s.env ?? "");
  if (s.autolog) await mgr.ensureLogging();
}

// Open every session in a folder (and its subfolders), one after another so
// each tab is laid out before the next spawns.
async function openFolder(folder: string) {
  const all = sessionsUnder(saved, folder);
  for (const s of all) await openSaved(s);
  status(`opened ${all.length} session${all.length === 1 ? "" : "s"} from ${folder}`);
}

// Pull host aliases from ~/.ssh/config into an "ssh_config" folder.
async function importSshConfig() {
  try {
    const imported = await invoke<SavedSession[]>("ssh_config_import");
    const n = mergeImported(saved, imported);
    renderTree();
    if (n) void persist();
    status(n ? `imported ${n} host${n === 1 ? "" : "s"} from ~/.ssh/config` : "nothing new in ~/.ssh/config");
  } catch (e) {
    status(`import failed: ${e}`);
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

  // Folders are `/`-separated paths, drawn nested; the filter box narrows the
  // tree to matching sessions (see tree.ts).
  const groups = groupSessions(saved, treeFilterEl.value);
  if (groups.length === 0) {
    const empty = document.createElement("div");
    empty.className = "tree-empty";
    empty.textContent = "no sessions match the filter";
    treeEl.appendChild(empty);
    return;
  }

  for (const g of groups) {
    const indent = `${g.depth * 12}px`;
    if (g.folder) {
      const h = document.createElement("div");
      h.className = "folder";
      h.style.marginLeft = indent;
      const name = document.createElement("span");
      name.textContent = g.label;
      name.title = g.folder;
      const all = document.createElement("button");
      all.className = "folder-open";
      all.textContent = "▶";
      const under = sessionsUnder(saved, g.folder);
      all.title = `open all ${under.length} session${under.length === 1 ? "" : "s"} in ${g.folder}`;
      all.addEventListener("click", () => void openFolder(g.folder));
      h.append(name, all);
      treeEl.appendChild(h);
    }
    for (const s of g.items) {
      const row = document.createElement("div");
      row.className = "leaf kind-" + s.kind;
      row.style.marginLeft = indent;

      const label = document.createElement("span");
      label.className = "leaf-label";
      label.textContent = s.name;
      label.title = s.kind;
      label.addEventListener("click", () => void openSaved(s));

      // Auto-log toggle: start logging automatically when this row is opened.
      const lg = document.createElement("button");
      lg.className = "leaf-log" + (s.autolog ? " on" : "");
      lg.textContent = "●";
      lg.title = s.autolog ? "auto-log: on" : "auto-log: off";
      lg.addEventListener("click", (e) => {
        e.stopPropagation();
        s.autolog = !s.autolog;
        renderTree();
        void persist();
      });

      // Environment colour cue — cycle none → prod → lab → staging.
      const envs: Env[] = ["", "prod", "lab", "staging"];
      const ev = document.createElement("button");
      ev.className = "leaf-env" + (s.env ? " env-" + s.env : "");
      ev.textContent = s.env ? s.env[0].toUpperCase() : "○";
      ev.title = s.env ? `environment: ${s.env}` : "set environment colour";
      ev.addEventListener("click", (e) => {
        e.stopPropagation();
        const i = envs.indexOf(s.env ?? "");
        s.env = envs[(i + 1) % envs.length];
        renderTree();
        void persist();
      });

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
      row.appendChild(ev);
      row.appendChild(lg);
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
const castInputBar = document.getElementById("castInputBar")!;
const castInput = document.getElementById("castInput") as HTMLInputElement;
castBtn.addEventListener("click", () => {
  const on = mgr.toggleBroadcast();
  castBtn.classList.toggle("active", on);
  castInputBar.classList.toggle("hidden", !on);
  if (on) castInput.focus();
  updateInfo();
  status(on ? "broadcast ON — typing goes to selected tabs" : "broadcast off");
});
castInput.addEventListener("keydown", (e) => {
  if (e.key !== "Enter") return;
  e.preventDefault();
  const line = castInput.value;
  castInput.value = "";
  if (e.shiftKey) {
    // Rolling: one device at a time, halting on the first rejection.
    if (!line.trim()) return;
    void mgr.rollingSend(line, status).then(status);
  } else {
    mgr.sendToGroup(line + "\r");
  }
});
treeFilterEl.addEventListener("input", renderTree);
treeFilterEl.addEventListener("keydown", (e) => e.stopPropagation());
const logBtn = document.getElementById("log") as HTMLButtonElement;
logBtn.addEventListener("click", async () => {
  const msg = await mgr.toggleLog();
  logBtn.classList.toggle("active", msg.startsWith("logging →"));
  status(msg);
});
async function togglePlainLog() {
  const msg = await mgr.toggleLog(true);
  logBtn.classList.toggle("active", msg.startsWith("logging →"));
  status(msg);
}
const recBtn = document.getElementById("rec") as HTMLButtonElement;
recBtn.addEventListener("click", async () => {
  const msg = await mgr.toggleCast();
  recBtn.classList.toggle("active", msg.startsWith("recording →"));
  status(msg);
});
const hlBtn = document.getElementById("hl") as HTMLButtonElement;
hlBtn.addEventListener("click", () => {
  const on = toggleHighlight();
  hlBtn.classList.toggle("active", on);
  status(on ? "keyword highlighting on" : "keyword highlighting off");
});
const guardBtn = document.getElementById("guard") as HTMLButtonElement;
guardBtn.classList.add("active"); // paste-guard defaults on
guardBtn.addEventListener("click", () => {
  const on = guardBtn.classList.toggle("active");
  mgr.setGuard(on);
  status(on ? "paste-guard on" : "paste-guard off");
});
const themeBtn = document.getElementById("theme") as HTMLButtonElement;
themeBtn.addEventListener("click", () => {
  setTheme(!document.body.classList.contains("dark"));
  mgr.applyTheme(); // re-theme open terminals
});
// Panel openers (reached via the ⌘K palette — no longer toolbar buttons).
function doSftp() {
  const ssh = mgr.activeSsh();
  if (!ssh) {
    status("SFTP needs an active SSH tab");
    return;
  }
  openSftp(ssh);
}
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !pasteModal.classList.contains("hidden")) closePaste();
});

// --- scrollback search (⌘F) + font zoom (⌘ +/-/0) ---

const searchBar = document.getElementById("searchBar")!;
const searchInput = document.getElementById("searchInput") as HTMLInputElement;

function openSearch() {
  searchBar.classList.remove("hidden");
  searchInput.select();
  searchInput.focus();
}
function closeSearch() {
  searchBar.classList.add("hidden");
  mgr.clearSearch();
  mgr.active?.focus();
}
searchInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    if (e.shiftKey) mgr.searchPrev(searchInput.value);
    else mgr.searchNext(searchInput.value);
  } else if (e.key === "Escape") {
    e.preventDefault();
    closeSearch();
  }
});
document.getElementById("searchNext")!.addEventListener("click", () => mgr.searchNext(searchInput.value));
document.getElementById("searchPrev")!.addEventListener("click", () => mgr.searchPrev(searchInput.value));
document.getElementById("searchClose")!.addEventListener("click", closeSearch);

// When the last panel / palette / dialog closes — by Escape, its × button, or a
// palette command — put focus back on the terminal if it was left stranded on
// <body> or the closed panel's hidden input (typing otherwise went nowhere).
function refocusIfStranded() {
  const open = document.querySelectorAll(".modal:not(.hidden)").length;
  const a = document.activeElement as HTMLElement | null;
  const active = a ? { isBody: a === document.body, visible: a.offsetParent !== null } : null;
  if (needsRefocus(open, active)) mgr.active?.focus();
}
const modalWatch = new MutationObserver(() => queueMicrotask(refocusIfStranded));
for (const m of document.querySelectorAll(".modal")) {
  modalWatch.observe(m, { attributes: true, attributeFilter: ["class"] });
}
modalWatch.observe(document.body, { childList: true }); // ask() dialogs are added/removed

// Escape closes the open panel through its own close button, so each panel's
// cleanup still runs. Skipped while the paste-guard is up (handled above).
document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape" || !pasteModal.classList.contains("hidden")) return;
  const open = [...document.querySelectorAll<HTMLElement>(".modal:not(.hidden)")].pop();
  const closeId = open ? modalCloseId(open.id) : null;
  const btn = closeId ? document.getElementById(closeId) : null;
  if (!btn) return;
  e.preventDefault();
  btn.click();
  mgr.active?.focus();
});

document.addEventListener("keydown", (e) => {
  const sc = shortcutFor(e, IS_MAC);
  if (!sc) return;
  // ⌘↵ only means something in split; otherwise leave Enter alone.
  if (sc === "cyclePane" && !mgr.isSplit) return;
  e.preventDefault();
  switch (sc) {
    case "find":
      return openSearch();
    case "zoomIn":
      return mgr.setFontSize(setGlobalFontSize(currentFontSize() + 1));
    case "zoomOut":
      return mgr.setFontSize(setGlobalFontSize(currentFontSize() - 1));
    case "zoomReset":
      return mgr.setFontSize(setGlobalFontSize(13));
    case "palette":
      return openPalette();
    case "newTab":
      return openLocal();
    case "closeTab":
      return mgr.closeActive();
    case "sidebar":
      return toggleSidebar();
    case "split":
      return status(mgr.toggleSplit() ? "split: two panes" : "single pane");
    case "cyclePane":
      return mgr.cyclePane();
    case "promptUp":
      return mgr.jumpPrompt(-1);
    case "promptDown":
      return mgr.jumpPrompt(1);
    default:
      return mgr.activateIndex(Number(sc.slice(3)) - 1);
  }
});

// --- status bar info + sidebar collapse/resize ---

function updateInfo() {
  const s = mgr.active;
  const parts = [`${mgr.count} tab${mgr.count === 1 ? "" : "s"}`];
  if (s && s.device !== "unknown") parts.push(s.device);
  if (mgr.isBroadcasting) parts.push("cast ON");
  if (agentMode() !== "off") {
    parts.push(`agent ${agentMode() === "send" ? "read+send" : "read-only"} (${mgr.sharedCount} shared)`);
  }
  (document.getElementById("sbInfo") as HTMLElement).textContent = parts.join("  ·  ");
}

const appEl = document.getElementById("app")!;
const sidebarEl = document.getElementById("sidebar") as HTMLElement;
function toggleSidebar() {
  appEl.classList.toggle("sidebar-collapsed");
  mgr.fitActive();
}

try {
  const w = localStorage.getItem("ferrule-sidebar-w");
  if (w) sidebarEl.style.width = `${w}px`;
} catch {
  /* ignore */
}

let dragging = false;
document.getElementById("sidebarResize")!.addEventListener("mousedown", (e) => {
  dragging = true;
  e.preventDefault();
  document.body.style.cursor = "col-resize";
});
window.addEventListener("mousemove", (e) => {
  if (!dragging) return;
  sidebarEl.style.width = `${Math.max(150, Math.min(360, e.clientX))}px`;
});
window.addEventListener("mouseup", () => {
  if (!dragging) return;
  dragging = false;
  document.body.style.cursor = "";
  try {
    localStorage.setItem("ferrule-sidebar-w", String(parseInt(sidebarEl.style.width, 10)));
  } catch {
    /* ignore */
  }
  mgr.fitActive();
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

// --- triggers + workspace restore ----------------------------------------

// Output-line triggers: fire alerts / stop a runaway broadcast.
mgr.lineHandler = (id, line) => {
  const s = mgr.list().find((t) => t.id === id);
  runLine(s?.title ?? id, line);
};
initTriggers({
  notify: (msg) => status(msg),
  stopBroadcast: () => {
    if (!mgr.isBroadcasting) return false;
    castBtn.click();
    return true;
  },
});

// Persist the open tabs + layout (debounced) so the next launch restores them.
let wsTimer: ReturnType<typeof setTimeout> | undefined;
mgr.onChange = () => {
  updateInfo(); // tab count etc. — closing a background tab changes no active tab
  clearTimeout(wsTimer);
  wsTimer = setTimeout(() => {
    void invoke("blob_save", { key: "workspace", data: JSON.stringify(mgr.snapshot()) });
  }, 500);
};

async function restoreWorkspace(): Promise<boolean> {
  try {
    const raw = await invoke<string>("blob_load", { key: "workspace" });
    if (!raw) return false;
    const ws = JSON.parse(raw) as Workspace;
    const n = await mgr.restore(ws);
    if (n > 0) {
      status(`restored ${n} tab${n === 1 ? "" : "s"}`);
      updateInfo();
      return true;
    }
  } catch {
    /* corrupt / absent workspace — fall back to a fresh local shell */
  }
  return false;
}

// Boot: wire SFTP + snippets, list ports, load the tree, check the vault.
initSftp();
initSnippets(
  (text) => mgr.sendToActive(text),
  () => mgr.active?.device ?? "unknown"
);
initMacros({
  getActive: () => mgr.activeSession(),
  sendRaw: (text) => mgr.sendRawActive(text),
  getDevice: () => mgr.active?.device ?? "unknown",
});
initEvidence();
initTunnels({
  getActiveSsh: () => mgr.activeSsh(),
});
initConfigs({ getSnapshot: () => mgr.activeSnapshot() });
initBridge();
initAgent({
  status,
  toggleShare: () => mgr.toggleAgentShare(),
  refresh: updateInfo,
});

initXfer();
initChangeWindow({ getActive: () => mgr.activeSession(), status });

// --- vault: idle auto-lock + enable secrets -------------------------------

// Lock the vault after a stretch without input, or when the machine has slept
// (policy in idle.ts). Sessions already open are unaffected.
let lastActivity = Date.now();
let lastTick = Date.now();
for (const ev of ["keydown", "mousedown"]) {
  window.addEventListener(ev, () => (lastActivity = Date.now()), true);
}
setInterval(() => {
  const now = Date.now();
  const why = lockReason({ now, lastActivity, lastTick });
  lastTick = now;
  if (!why) return;
  lastActivity = now; // don't re-fire every tick
  void invoke<VaultStatus>("vault_status").then(async (st) => {
    if (!st.unlocked) return;
    await invoke("vault_lock");
    await refreshVault();
    status(why === "sleep" ? "vault locked (the machine slept)" : "vault locked after 15 min idle");
  });
}, TICK_MS);

// An enable secret is stored per tab, apart from the login password, and is
// only ever typed when asked — the backend writes it; it never comes back here.
async function storeEnable() {
  const s = mgr.active;
  const key = s ? enableKey(s.spec) : null;
  if (!key) return status("enable secret: needs a device tab");
  if (!credPassEl.value) return status("enable secret: type it in the 🔑 field first (vault unlocked)");
  try {
    await invoke("vault_set", { id: key, secret: credPassEl.value });
    credPassEl.value = "";
    await refreshVault();
    status(`stored enable secret for ${s!.title}`);
  } catch (e) {
    status(`${e}`);
  }
}

async function typeEnable() {
  const s = mgr.active;
  const key = s ? enableKey(s.spec) : null;
  if (!s || !key) return status("enable secret: needs a device tab");
  try {
    await invoke("vault_type", { id: s.id, credId: key });
    status("enable secret typed");
  } catch (e) {
    status(`${e}`);
  }
}

async function serialBreak() {
  const s = mgr.active;
  if (!s) return status("no active session");
  try {
    await invoke("serial_break", { id: s.id });
    status("Break sent");
  } catch (e) {
    status(`${e}`);
  }
}

// Send captures to an engagement folder instead of the app config dir.
async function chooseEvidenceDir() {
  try {
    const cur = await invoke<{ chosen: string | null; active: string }>("evidence_dir_get");
    const dir = await askText(
      "Evidence directory",
      `Logs, casts and snapshots go to <dir>/ferrule/. Now: ${cur.active}. Leave empty for the default.`,
      cur.chosen ?? ""
    );
    if (dir === null) return;
    const active = await invoke<string>("evidence_dir_set", { dir });
    status(active ? `evidence → ${active}` : "evidence → default (app config dir)");
  } catch (e) {
    status(`${e}`);
  }
}

// Seal finished logs / casts / snapshots to the vault key (see evidence.rs).
async function toggleSeal() {
  try {
    const st = await invoke<{ on: boolean; available: boolean }>("evidence_seal_get");
    await invoke("evidence_seal_set", { on: !st.on });
    status(
      st.on
        ? "evidence sealing off — new captures stay plaintext"
        : "evidence sealing ON — finished logs, casts and snapshots are encrypted to the vault key"
    );
  } catch (e) {
    status(`${e}`);
  }
}

// Command palette — reuses existing button handlers via .click() to stay DRY;
// tabs and saved sessions are added fresh each time it opens.
function clickBtn(id: string) {
  (document.getElementById(id) as HTMLButtonElement | null)?.click();
}
function buildCommands(): PaletteCommand[] {
  const cmds: PaletteCommand[] = [
    { title: "New local shell tab", hint: "⌘T", run: openLocal },
    { title: "Connect SSH…", hint: "focus bar", run: () => targetEl.focus() },
    { title: "Serial: rescan ports", run: () => void rescanPorts() },
    { title: "Find in scrollback", hint: "⌘F", run: openSearch },
    { title: "Toggle broadcast (cast)", run: () => clickBtn("cast") },
    { title: "Toggle paste-guard", run: () => clickBtn("guard") },
    { title: "Toggle logging (active tab)", run: () => clickBtn("log") },
    { title: "Toggle recording (active tab)", run: () => clickBtn("rec") },
    { title: "Toggle split pane", hint: "⌘D", run: () => mgr.toggleSplit() },
    { title: "Toggle keyword highlight", run: () => clickBtn("hl") },
    { title: "Toggle light / dark", run: () => clickBtn("theme") },
    { title: "Open SFTP browser", run: doSftp },
    { title: "Open snippets", run: openSnippets },
    { title: "Open macros (expect/send)", run: openMacros },
    { title: "Open triggers", run: openTriggers },
    { title: "Open tunnels (port-forward / SOCKS)", run: openTunnels },
    { title: "Open config snapshots / diff", run: openConfigs },
    { title: "Open logs & casts", run: openEvidence },
    {
      title: mgr.isAutoReconnect ? "Auto-reconnect: ON → turn off" : "Auto-reconnect dropped links",
      run: () => status(mgr.setAutoReconnect(!mgr.isAutoReconnect) ? "auto-reconnect ON" : "auto-reconnect off"),
    },
    { title: "Evidence: toggle sealing (encrypt at rest)", run: () => void toggleSeal() },
    { title: "Evidence: set directory (engagement folder)…", run: () => void chooseEvidenceDir() },
    { title: "Toggle logging — plain text + timestamps (active tab)", run: () => void togglePlainLog() },
    { title: "Change window: capture BEFORE config", run: captureBefore },
    { title: "Change window: capture AFTER config + diff", run: captureAfter },
    { title: "Serial: send Break", run: () => void serialBreak() },
    {
      title: "Send file to device (XMODEM / YMODEM)…",
      run: () => openXfer(mgr.active ? { id: mgr.active.id, title: mgr.active.title } : null, status),
    },
    { title: "Sessions: import hosts from ~/.ssh/config", run: () => void importSshConfig() },
    { title: "Vault: store 🔑 field as ENABLE secret (active tab)", run: () => void storeEnable() },
    { title: "Vault: type ENABLE secret into active tab", run: () => void typeEnable() },
    ...agentCommands(),
    { title: "Open netssh console", run: openBridge },
    { title: "Open copilot (ai)", run: openCopilot },
    { title: "Save active session to tree (★)", run: () => clickBtn("save") },
    { title: "Vault: unlock / lock", run: () => clickBtn("vaultBtn") },
  ];
  for (const t of mgr.list()) {
    cmds.push({ title: `Tab: ${t.title}`, hint: t.active ? "active" : "", run: () => mgr.activate(t.id) });
  }
  for (const s of saved) {
    cmds.push({ title: `Open saved: ${s.name}`, hint: s.folder || s.kind, run: () => void openSaved(s) });
  }
  return cmds;
}
initPalette(buildCommands);

initCopilot({
  context: () => mgr.activeContext(),
  device: () => mgr.active?.device ?? "unknown",
  send: (text) => mgr.sendToActive(text),
});
void rescanPorts();
void loadTree();
void refreshVault();
// Restore last session's tabs; if there were none, start a fresh local shell.
void restoreWorkspace().then((restored) => {
  if (!restored) openLocal();
});
