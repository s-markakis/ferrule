import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import "@xterm/xterm/css/xterm.css";
import { SessionManager } from "./manager";
import type { PasteRequest } from "./manager";
import type { Session } from "./session";
import type { SavedSession } from "./types";
import { savedToSpec, specToSaved, sshKey, parseConnect, enableKey } from "./types";
import { initConnect, openConnect, rescanPorts } from "./connect";
import { icon } from "./icon";
import { menuButton, openMenu } from "./menu";
import type { MenuItem } from "./menu";
import { lockReason, TICK_MS } from "./idle";
import { askText } from "./ask";
import { initChangeWindow, captureBefore, captureAfter } from "./changewin";
import { initXfer, openXfer } from "./xfer";
import { groupSessions, sessionsUnder, mergeImported } from "./tree";
import { isHighlight, toggleHighlight } from "./highlight";
import { deviceLabel, isNetworkDevice } from "./detect";
import { initSftp, openSftp } from "./sftp";
import { initSnippets, openSnippets } from "./snippets";
import { initMacros, openMacros } from "./macros";
import { initTriggers, openTriggers, runLine } from "./triggers";
import { initEvidence, openEvidence } from "./evidence";
import { initTunnels, openTunnels } from "./tunnels";
import { initConfigs, openConfigs } from "./configs";
import { initBackups, openBackups } from "./backup";
import { changeSessionClosed, initChange, renderChange, startChange } from "./change";
import { initRollout, openRollout } from "./rolloutui";
import { initTables, openTables } from "./tableview";
import { checkForUpdate, checksAtLaunch, toggleLaunchCheck } from "./update";
import type { Env } from "./types";
import { initBridge, openBridge } from "./bridge";
import { initCopilot, openCopilot } from "./copilot";
import type { Workspace } from "./manager";
import type { PaletteCommand } from "./palette";
import { initPalette, openPalette } from "./palette";
import { initialDark, isDark, setTheme } from "./theme";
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
const quickEl = document.getElementById("quick") as HTMLInputElement;
const treeEl = document.getElementById("tree")!;
const vaultPassEl = document.getElementById("vaultPass") as HTMLInputElement;
const vaultBtn = document.getElementById("vaultBtn") as HTMLButtonElement;
const vaultStateEl = document.getElementById("vaultState") as HTMLDivElement;
const credPassEl = document.getElementById("credPass") as HTMLInputElement;
const credSetBtn = document.getElementById("credSet") as HTMLButtonElement;
const enableSetBtn = document.getElementById("enableSet") as HTMLButtonElement;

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
    "modal-info" + (req.targetCount > 1 || req.device.endsWith("-config") ? " danger" : "");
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
  if (s && !s.closed && isNetworkDevice(s.device)) {
    banner.textContent = `Live device: ${deviceLabel(s.device)}`;
    banner.className = "banner show" + (s.device.endsWith("-config") ? " danger" : "");
  } else {
    banner.className = "banner";
    banner.textContent = "";
  }
}

const mgr = new SessionManager(
  termsEl,
  tabsEl,
  (s) => {
    status(s ? s.title : "");
    // Keep the log toggle + banner in sync with the newly-active tab.
    document.getElementById("log")?.classList.toggle("active", !!s && mgr.isLogging(s.id));
    document.getElementById("rec")?.classList.toggle("active", !!s && mgr.isRecording(s.id));
    updateBanner(s);
    updateInfo();
    renderChange();
    void getCurrentWindow().setTitle(s ? `ferrule — ${s.title}` : "ferrule");
  },
  requestPaste
);

initChange({
  active: () => mgr.active,
  exists: (id) => mgr.all().some((s) => s.id === id),
  reconnect: (id) => void mgr.reconnectQuietly(id),
  status,
});

// Backend output routed to the tab that owns it.
listen<{ id: string; b64: string }>("pty://data", (e) =>
  mgr.route(e.payload.id, b64ToBytes(e.payload.b64))
);
listen<{ id: string } & ExitInfo>("pty://exit", (e) => {
  mgr.markClosed(e.payload.id, { code: e.payload.code ?? null, auth_failed: !!e.payload.auth_failed });
  changeSessionClosed(e.payload.id);
  updateInfo();
});

// Re-measure whenever the terminal area changes size for any reason: the window,
// the sidebar, or a bar appearing above it. Do it right here, not in a later
// frame: by then the browser has clamped xterm's scroll position, xterm takes
// that for the user scrolling up, and the prompt ends up out of view.
new ResizeObserver(() => mgr.fitActive()).observe(termsEl);

// --- connecting -> new tabs ---------------------------------------------

const treeFilterEl = document.getElementById("treeFilter") as HTMLInputElement;

// Quick connect: SSH by default; telnet://… or tcp://… opens a TCP session.
function quickConnect() {
  const spec = parseConnect(quickEl.value, false);
  if (!spec) {
    status("Enter user@host, telnet://host[:port] or tcp://host:port");
    return;
  }
  quickEl.value = "";
  void mgr.open(spec);
  if (spec.kind === "tcp" && spec.telnet) status("Telnet is not encrypted: credentials cross the network readable");
}

function openLocal() {
  void mgr.open({ kind: "local" });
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
    empty.textContent = "No saved sessions yet. Use + to save the one you have open.";
    treeEl.appendChild(empty);
    return;
  }

  // Folders are `/`-separated paths, drawn nested; the filter box narrows the
  // tree to matching sessions (see tree.ts).
  const groups = groupSessions(saved, treeFilterEl.value);
  if (groups.length === 0) {
    const empty = document.createElement("div");
    empty.className = "tree-empty";
    empty.textContent = "No sessions match the filter.";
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
      all.className = "tool";
      all.append(icon("play"));
      const under = sessionsUnder(saved, g.folder);
      all.title = `Open all ${under.length} session${under.length === 1 ? "" : "s"} in ${g.folder}`;
      all.addEventListener("click", () => void openFolder(g.folder));
      h.append(name, all);
      treeEl.appendChild(h);
    }
    for (const s of g.items) {
      const row = document.createElement("div");
      row.className = "leaf";
      row.style.marginLeft = indent;
      row.title = [s.kind.toUpperCase(), s.host ?? s.path, s.env && `environment: ${s.env}`].filter(Boolean).join(" · ");
      row.addEventListener("click", () => {
        appEl.classList.remove("sidebar-open");
        void openSaved(s);
      });

      const dot = document.createElement("span");
      dot.className = "dot" + (s.env ? " env-" + s.env : "");
      const label = document.createElement("span");
      label.className = "leaf-label";
      label.textContent = s.name;
      row.append(dot, label);
      if (s.kind !== "ssh") {
        const kind = document.createElement("span");
        kind.className = "leaf-kind";
        kind.textContent = s.kind === "tcp" && s.telnet ? "telnet" : s.kind;
        row.appendChild(kind);
      }
      if (s.autolog) {
        const lg = document.createElement("span");
        lg.className = "leaf-log";
        lg.textContent = "log";
        lg.title = "Logs automatically when opened";
        row.appendChild(lg);
      }

      const more = document.createElement("button");
      more.className = "tool";
      more.title = "Options";
      more.setAttribute("aria-label", `Options for ${s.name}`);
      more.append(icon("more"));
      more.addEventListener("click", (e) => {
        e.stopPropagation();
        const r = more.getBoundingClientRect();
        openMenu(savedMenu(s), { x: r.left, y: r.bottom + 2 });
      });
      row.addEventListener("contextmenu", (e) => {
        e.preventDefault();
        openMenu(savedMenu(s), { x: e.clientX, y: e.clientY });
      });
      row.appendChild(more);
      treeEl.appendChild(row);
    }
  }
}

function savedMenu(s: SavedSession): MenuItem[] {
  const edit = (change: () => void) => () => {
    change();
    renderTree();
    void persist();
  };
  const env = (label: string, value: Env): MenuItem => ({
    label,
    checked: (s.env ?? "") === value,
    run: edit(() => (s.env = value)),
  });
  return [
    { label: "Open", run: () => void openSaved(s) },
    { label: "Rename…", run: () => void askText("Rename session", "", s.name).then((n) => n?.trim() && edit(() => (s.name = n.trim()))()) },
    {
      label: "Move to folder…",
      run: () =>
        void askText("Move to folder", "Use / for subfolders, e.g. Client/Site. Leave empty for the top level.", s.folder ?? "").then(
          (f) => f !== null && edit(() => (s.folder = f.trim() || undefined))()
        ),
    },
    { label: "Log automatically", checked: !!s.autolog, run: edit(() => (s.autolog = !s.autolog)) },
    { heading: "Environment" },
    env("None", ""),
    env("Production", "prod"),
    env("Staging", "staging"),
    env("Lab", "lab"),
    "-",
    { label: "Remove from sidebar", danger: true, run: edit(() => (saved = saved.filter((x) => x !== s))) },
  ];
}

function save(entry: SavedSession) {
  saved.push(entry);
  renderTree();
  void persist();
  status(`Saved ${entry.name}${entry.folder ? ` in ${entry.folder}` : ""}`);
}

async function saveActive() {
  const s = mgr.active;
  if (!s) {
    status("No active session to save");
    return;
  }
  const folder = await askText(`Save “${s.title}”`, "Folder, e.g. Client/Site. Leave empty for the top level.");
  if (folder === null) return;
  save({ ...specToSaved(s.spec, s.title, folder.trim() || undefined), env: s.env || undefined });
}

// --- credential vault -----------------------------------------------------

interface VaultStatus {
  exists: boolean;
  unlocked: boolean;
  count: number;
}

let vaultUnlocked = false;

async function refreshVault() {
  let st: VaultStatus;
  try {
    st = await invoke<VaultStatus>("vault_status");
  } catch (e) {
    vaultStateEl.textContent = `vault error: ${e}`;
    return;
  }
  vaultUnlocked = st.unlocked;
  vaultBtn.textContent = st.unlocked ? "Lock" : st.exists ? "Unlock" : "Create vault";
  vaultPassEl.classList.toggle("hidden", st.unlocked);
  vaultStateEl.textContent = st.unlocked
    ? `Unlocked. ${st.count} saved password${st.count === 1 ? "" : "s"}.`
    : st.exists
      ? ""
      : "There is no vault yet. Choose a passphrase to create one.";
  document.getElementById("vaultBadge")!.textContent = st.unlocked ? "Unlocked" : st.exists ? "Locked" : "Not set up";
  document.getElementById("vaultIcon")!.replaceChildren(icon(st.unlocked ? "unlock" : "lock"));
  const spec = mgr.active?.spec;
  document.getElementById("vaultCred")!.classList.toggle("hidden", !st.unlocked || !spec || !enableKey(spec));
  document.getElementById("vaultTarget")!.textContent = mgr.active?.title ?? "";
  credPassEl.disabled = !st.unlocked;
  credSetBtn.disabled = !st.unlocked || !spec || !sshKey(spec);
  enableSetBtn.disabled = !st.unlocked;
}

function openVault() {
  document.getElementById("vaultModal")!.classList.remove("hidden");
  void refreshVault().then(() => (vaultUnlocked ? credPassEl : vaultPassEl).focus());
}

function closeVault() {
  vaultPassEl.value = "";
  credPassEl.value = "";
  document.getElementById("vaultModal")!.classList.add("hidden");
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
    vaultStateEl.textContent = "Enter a passphrase.";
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
    vaultStateEl.textContent = "The active tab is not an SSH session.";
    return;
  }
  if (!credPassEl.value) {
    vaultStateEl.textContent = "Enter a password.";
    return;
  }
  try {
    await invoke("vault_set", { id: key, secret: credPassEl.value });
    credPassEl.value = "";
    await refreshVault();
    vaultStateEl.textContent = `Saved the password for ${key}.`;
  } catch (e) {
    vaultStateEl.textContent = `${e}`;
  }
}

// --- wiring ---------------------------------------------------------------

document.getElementById("newBtn")!.addEventListener("click", () => openConnect());
document.getElementById("emptyNew")!.addEventListener("click", () => openConnect());
document.getElementById("emptyLocal")!.addEventListener("click", openLocal);
document.getElementById("tabNew")!.addEventListener("click", openLocal);
document.getElementById("save")!.addEventListener("click", () => void saveActive());
document.getElementById("vaultOpen")!.addEventListener("click", openVault);
document.getElementById("vaultClose")!.addEventListener("click", closeVault);
enableSetBtn.addEventListener("click", () => void storeEnable());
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
  status(on ? "Broadcast on: typing goes to every selected tab" : "Broadcast off");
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
function doHighlight() {
  status(toggleHighlight() ? "Keyword highlighting on" : "Keyword highlighting off");
}
let guardOn = true; // paste-guard defaults on
function doGuard() {
  guardOn = !guardOn;
  mgr.setGuard(guardOn);
  status(guardOn ? "Multi-line pastes ask first" : "Multi-line pastes are sent without asking");
}
function doTheme() {
  setTheme(!isDark());
  mgr.applyTheme(); // re-theme open terminals
}
function doSplit() {
  const was = mgr.isSplit;
  const on = mgr.toggleSplit();
  status(on ? "Two sessions side by side" : was ? "Single session" : "Split needs a second open session");
}
// Panel openers (Tools menu and ⌘K palette).
function doSftp() {
  const ssh = mgr.activeSsh();
  if (!ssh) {
    status("SFTP needs an active SSH session");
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
  // Not offsetParent: that is null for position:fixed too, i.e. for an open menu.
  const active = a ? { isBody: a === document.body, visible: a.getClientRects().length > 0 } : null;
  if (needsRefocus(open, active)) mgr.active?.focus();
}
// The other way round: while a dialog is open the terminal behind it must not
// have the keyboard, or what is typed goes to a live device out of sight.
function keepFocusInDialog() {
  const open = [...document.querySelectorAll<HTMLElement>(".modal:not(.hidden)")].pop();
  if (!open || !termsEl.contains(document.activeElement)) return;
  const box = (open.firstElementChild ?? open) as HTMLElement;
  box.tabIndex = -1;
  box.focus();
}
termsEl.addEventListener("focusin", keepFocusInDialog);
const modalWatch = new MutationObserver(() =>
  queueMicrotask(() => {
    refocusIfStranded();
    keepFocusInDialog();
  })
);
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
  // Not behind an open dialog: ⌘W there would close a live session out of sight.
  if (document.querySelector(".modal:not(.hidden)")) return e.preventDefault();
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
      return doSplit();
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
  document.getElementById("empty")!.classList.toggle("hidden", mgr.count > 0);
  document.getElementById("splitBtn")!.classList.toggle("active", mgr.isSplit);
  const parts = [`${mgr.count} session${mgr.count === 1 ? "" : "s"}`];
  if (s && s.device !== "unknown") parts.push(deviceLabel(s.device));
  if (mgr.isBroadcasting) parts.push("Broadcast on");
  if (agentMode() !== "off") {
    parts.push(`Agent ${agentMode() === "send" ? "read+send" : "read-only"} (${mgr.sharedCount} shared)`);
  }
  (document.getElementById("sbInfo") as HTMLElement).textContent = parts.join("  ·  ");
}

const appEl = document.getElementById("app")!;
const sidebarEl = document.getElementById("sidebar") as HTMLElement;
// Below this width the sidebar floats over the terminal (see styles.css), so
// the toggle opens it on request instead of collapsing it.
const narrow = window.matchMedia("(max-width: 760px)");
function toggleSidebar() {
  appEl.classList.toggle(narrow.matches ? "sidebar-open" : "sidebar-collapsed");
}
narrow.addEventListener("change", () => appEl.classList.remove("sidebar-open"));
termsEl.addEventListener("mousedown", () => appEl.classList.remove("sidebar-open"));
document.getElementById("sidebarBtn")!.addEventListener("click", toggleSidebar);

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
  sidebarEl.style.width = `${Math.max(170, Math.min(380, e.clientX))}px`;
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
});
quickEl.addEventListener("keydown", (e) => {
  if (e.key === "Enter") quickConnect();
  else if (e.key === "Escape") mgr.active?.focus();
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
  if (!credPassEl.value) return status("enable secret: type it in the vault window first");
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
    { title: "New session…", hint: "SSH, Telnet, TCP, serial", run: () => openConnect() },
    { title: "Quick connect", run: () => quickEl.focus() },
    { title: "Serial: rescan ports", run: () => void rescanPorts() },
    { title: "Find in scrollback", hint: "⌘F", run: openSearch },
    { title: "Toggle broadcast", run: () => clickBtn("cast") },
    { title: "Toggle paste-guard", run: () => doGuard() },
    { title: "Toggle logging (active tab)", run: () => clickBtn("log") },
    { title: "Toggle recording (active tab)", run: () => clickBtn("rec") },
    { title: "Toggle split pane", hint: "⌘D", run: doSplit },
    { title: "Toggle keyword highlight", run: () => doHighlight() },
    { title: "Toggle light / dark", run: () => doTheme() },
    { title: "Open SFTP browser", run: doSftp },
    { title: "Open snippets", run: openSnippets },
    { title: "Open macros (expect/send)", run: openMacros },
    { title: "Open triggers", run: openTriggers },
    { title: "Open tunnels (port-forward / SOCKS)", run: openTunnels },
    { title: "Open config snapshots / diff", run: openConfigs },
    { title: "Open backups and drift", run: openBackups },
    { title: "Open logs & recordings", run: openEvidence },
    { title: "Check for updates", run: () => void checkForUpdate(status) },
    {
      title: mgr.isAutoReconnect ? "Auto-reconnect: ON → turn off" : "Auto-reconnect dropped links",
      run: () => status(mgr.setAutoReconnect(!mgr.isAutoReconnect) ? "auto-reconnect ON" : "auto-reconnect off"),
    },
    { title: "Evidence: toggle sealing (encrypt at rest)", run: () => void toggleSeal() },
    { title: "Evidence: set directory (engagement folder)…", run: () => void chooseEvidenceDir() },
    { title: "Toggle logging — plain text + timestamps (active tab)", run: () => void togglePlainLog() },
    { title: "Protected change: undo unless kept…", run: () => void startChange() },
    { title: "Staged rollout to several devices…", run: openRollout },
    { title: "Open tables (interfaces, routes, neighbours…)", run: openTables },
    { title: "Change window: capture BEFORE config", run: captureBefore },
    { title: "Change window: capture AFTER config + diff", run: captureAfter },
    { title: "Serial: send Break", run: () => void serialBreak() },
    {
      title: "Send file to device (XMODEM / YMODEM)…",
      run: () => openXfer(mgr.active ? { id: mgr.active.id, title: mgr.active.title } : null, status),
    },
    { title: "Sessions: import hosts from ~/.ssh/config", run: () => void importSshConfig() },
    { title: "Vault: save an enable secret (active tab)", run: openVault },
    { title: "Vault: type ENABLE secret into active tab", run: () => void typeEnable() },
    ...agentCommands(),
    { title: "Open netssh console", run: openBridge },
    { title: "Open copilot", run: openCopilot },
    { title: "Save active session to sidebar", run: () => void saveActive() },
    { title: "Open vault", run: () => openVault() },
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

// --- toolbar: shortcuts and menus ------------------------------------------

document.getElementById("splitBtn")!.addEventListener("click", doSplit);
// These buttons act on the terminal, so pressing one leaves the keyboard there;
// otherwise the next command typed goes nowhere.
for (const id of ["toolbar", "tabstrip"]) {
  document.getElementById(id)!.addEventListener("mousedown", (e) => {
    if ((e.target as HTMLElement).closest("button")) e.preventDefault();
  });
}
document.getElementById("findBtn")!.addEventListener("click", openSearch);
const key = (k: string) => (IS_MAC ? "⌘" : "Ctrl+Shift+") + k;
const focusTerm = () => mgr.active?.focus();

menuButton(document.getElementById("sessionMenu")!, () => {
  const s = mgr.active;
  const none = !s;
  const ssh = !!mgr.activeSsh();
  const wire = s?.spec.kind === "serial" || s?.spec.kind === "tcp";
  return [
    { label: "New session…", run: () => openConnect() },
    { label: "New local shell", hint: key("T"), run: openLocal },
    { label: "Save to sidebar…", disabled: none, run: () => void saveActive() },
    { label: "Reconnect", disabled: !s?.closed, run: () => void mgr.reconnect(s!.id) },
    { label: "Close", hint: key("W"), disabled: none, run: () => mgr.closeActive() },
    "-",
    { label: "Find…", hint: key("F"), disabled: none, run: openSearch },
    { label: "Split view", hint: key("D"), checked: mgr.isSplit, disabled: mgr.count < 2, run: doSplit },
    { label: "Broadcast typing", checked: mgr.isBroadcasting, disabled: none, run: () => clickBtn("cast") },
    "-",
    { label: "Log to file", checked: !!s && mgr.isLogging(s.id), disabled: none, run: () => clickBtn("log") },
    { label: "Log as plain text", disabled: none || mgr.isLogging(s!.id), run: () => void togglePlainLog() },
    { label: "Record session", checked: !!s && mgr.isRecording(s.id), disabled: none, run: () => clickBtn("rec") },
    "-",
    { label: "Type enable secret", disabled: none || s!.spec.kind === "local", run: () => void typeEnable() },
    { label: "Browse files (SFTP)…", disabled: !ssh, run: doSftp },
    {
      label: "Send file (XMODEM / YMODEM)…",
      disabled: !wire,
      run: () => openXfer(mgr.active ? { id: mgr.active.id, title: mgr.active.title } : null, status),
    },
    { label: "Send Break", disabled: s?.spec.kind !== "serial", run: () => void serialBreak() },
  ];
}, focusTerm);

menuButton(document.getElementById("toolsMenu")!, () => [
  { label: "Command palette…", hint: key("K"), run: openPalette },
  "-",
  { heading: "Automate" },
  { label: "Snippets…", run: openSnippets },
  { label: "Macros…", run: openMacros },
  { label: "Triggers…", run: openTriggers },
  { heading: "Changes" },
  { label: "Protected change…", disabled: !mgr.active || mgr.active.closed, run: () => void startChange() },
  { label: "Staged rollout…", run: openRollout },
  { label: "Capture config before", disabled: !mgr.active, run: captureBefore },
  { label: "Capture config after, and compare", disabled: !mgr.active, run: captureAfter },
  { label: "Config snapshots…", run: openConfigs },
  { label: "Backups and drift…", run: openBackups },
  { heading: "Network" },
  { label: "Tables…", run: openTables },
  { label: "Tunnels…", run: openTunnels },
  { label: "netssh console…", run: openBridge },
  { label: "Copilot…", run: openCopilot },
  { heading: "Evidence" },
  { label: "Logs & recordings…", run: openEvidence },
], focusTerm);

menuButton(document.getElementById("settingsMenu")!, () => [
  { label: "Dark appearance", checked: isDark(), run: doTheme },
  { label: "Larger text", hint: key("+"), run: () => mgr.setFontSize(setGlobalFontSize(currentFontSize() + 1)) },
  { label: "Smaller text", hint: key("−"), run: () => mgr.setFontSize(setGlobalFontSize(currentFontSize() - 1)) },
  { label: "Highlight keywords", checked: isHighlight(), run: doHighlight },
  "-",
  { label: "Confirm multi-line pastes", checked: guardOn, run: doGuard },
  {
    label: "Reconnect dropped sessions",
    checked: mgr.isAutoReconnect,
    run: () => status(mgr.setAutoReconnect(!mgr.isAutoReconnect) ? "Auto-reconnect on" : "Auto-reconnect off"),
  },
  "-",
  { label: "Vault…", run: openVault },
  { label: "Import hosts from ~/.ssh/config", run: () => void importSshConfig() },
  { label: "Evidence folder…", run: () => void chooseEvidenceDir() },
  { label: "Turn evidence encryption on or off", run: () => void toggleSeal() },
  "-",
  ...agentCommands().map((c) => ({ label: c.title, run: c.run })),
  "-",
  { label: "Check for updates now", run: () => void checkForUpdate(status) },
  {
    label: "Check for updates at launch",
    checked: checksAtLaunch(),
    run: () => status(toggleLaunchCheck() ? "ferrule will ask GitHub for a newer version at launch" : "Update check at launch is off"),
  },
], focusTerm);

initConnect({
  folders: () => [...new Set(saved.map((s) => s.folder).filter((f): f is string => !!f))].sort(),
  open: (r) => {
    void mgr.open(r.spec, r.title, r.env);
    if (r.save) save({ ...specToSaved(r.spec, r.title, r.folder), env: r.env || undefined });
  },
});

initCopilot({
  context: () => mgr.activeContext(),
  device: () => mgr.active?.device ?? "unknown",
  send: (text) => mgr.sendToActive(text),
});
void rescanPorts();
void loadTree();
void refreshVault();
initBackups();
initRollout({
  sessions: () => mgr.all(),
  chosen: () => mgr.broadcastGroup,
  active: () => mgr.active,
  reconnect: (id) => void mgr.reconnectQuietly(id),
  status,
});
initTables({ sessions: () => mgr.all(), active: () => mgr.active });
if (checksAtLaunch()) void checkForUpdate(status, true);
// Restore last session's tabs; if there were none, start a fresh local shell.
void restoreWorkspace().then((restored) => {
  if (!restored) openLocal();
});
