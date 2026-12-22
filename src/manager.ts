import { invoke } from "@tauri-apps/api/core";
import { Session } from "./session";
import type { Spec, Env } from "./types";
import { sshKey, toCr, parseFraming } from "./types";
import { findError } from "./capture";
import type { Device } from "./detect";
import { deviceShort } from "./detect";
import type { ExitInfo } from "./wire";
import { reconnectDecision } from "./wire";
import { afterClose } from "./panes";
import { icon } from "./icon";

function newId(): string {
  try {
    return crypto.randomUUID();
  } catch {
    return "s-" + Math.random().toString(36).slice(2) + Date.now().toString(36);
  }
}

// A persisted workspace: the open tabs and their layout, restored on launch.
export interface Workspace {
  tabs: { spec: Spec; title: string; env?: Env }[];
  activeIndex: number;
  split: boolean;
  secondaryIndex: number | null;
}

// A multi-line paste awaiting the user's confirmation.
export interface PasteRequest {
  text: string;
  lineCount: number;
  targetCount: number; // how many sessions it would hit (broadcast-aware)
  device: Device;
  commit: () => void;
}

// Owns the live tabs: creation, switching, closing, and routing backend output
// to the tab that owns it. Insertion order (Map) is tab order.
export class SessionManager {
  private sessions = new Map<string, Session>();
  private activeId: string | null = null;
  private broadcasting = false;
  private group = new Set<string>(); // tabs selected for broadcast
  private logging = new Set<string>(); // tabs currently logging
  private recording = new Set<string>(); // tabs recording an asciinema cast
  private dragId: string | null = null; // tab being dragged
  private split = false; // two panes side by side
  private secondaryId: string | null = null; // the second pane in split mode
  private guard = true; // paste-guard: confirm multi-line pastes
  private autoReconnect = false; // re-spawn ssh/serial tabs that drop
  private reconnectAttempts = new Map<string, number>(); // id -> consecutive failed tries
  private shared = new Set<string>(); // tabs the agent (control socket) may see

  // Fired on each complete output line (the manager runs triggers on it).
  lineHandler?: (id: string, line: string) => void;
  // Fired after a structural change (open/close/rename/reorder/split/active),
  // so the host can persist the workspace layout.
  onChange?: () => void;

  constructor(
    private readonly termsEl: HTMLElement,
    private readonly tabsEl: HTMLElement,
    private readonly onActiveChange: (s: Session | null) => void,
    private readonly requestPaste: (req: PasteRequest) => void
  ) {}

  get active(): Session | null {
    return this.activeId ? this.sessions.get(this.activeId) ?? null : null;
  }

  get count(): number {
    return this.sessions.size;
  }

  get isBroadcasting(): boolean {
    return this.broadcasting;
  }

  // Tab list for the command palette / index switching.
  list(): { id: string; title: string; active: boolean }[] {
    return [...this.sessions.values()].map((s) => ({
      id: s.id,
      title: s.title,
      active: s.id === this.activeId,
    }));
  }

  all(): Session[] {
    return [...this.sessions.values()];
  }

  get broadcastGroup(): Set<string> {
    return this.broadcasting ? new Set(this.group) : new Set();
  }

  activateIndex(i: number) {
    const id = [...this.sessions.keys()][i];
    if (id) this.activate(id);
  }

  closeActive() {
    if (this.activeId) void this.close(this.activeId);
  }

  rename(id: string, title: string) {
    const s = this.sessions.get(id);
    if (!s || !title.trim()) return;
    s.title = title.trim();
    this.syncMeta(s);
    this.renderTabs();
    if (id === this.activeId) this.onActiveChange(s);
    this.changed();
  }

  // Move tab `fromId` to the position of `toId` (drag reorder). Map keeps
  // insertion order, so we rebuild it in the new order.
  reorder(fromId: string, toId: string) {
    if (fromId === toId) return;
    const entries = [...this.sessions.entries()];
    const from = entries.findIndex(([id]) => id === fromId);
    const to = entries.findIndex(([id]) => id === toId);
    if (from < 0 || to < 0) return;
    const [moved] = entries.splice(from, 1);
    entries.splice(to, 0, moved);
    this.sessions = new Map(entries);
    this.renderTabs();
    this.changed();
  }

  // Keystrokes from a tab: fan out to the whole group when broadcasting and the
  // typing tab is a member; otherwise just that tab.
  private handleInput(fromId: string, data: string) {
    if (this.broadcasting && this.group.has(fromId)) {
      for (const tid of this.group) {
        if (this.sessions.has(tid)) void invoke("pty_write", { id: tid, data });
      }
    } else {
      void invoke("pty_write", { id: fromId, data });
    }
  }

  toggleBroadcast(): boolean {
    this.broadcasting = !this.broadcasting;
    // Turning it on with nothing selected would be a silent no-op; seed the
    // group with the active tab so at least typing lands somewhere visible.
    if (this.broadcasting && this.group.size === 0 && this.activeId) {
      this.group.add(this.activeId);
    }
    this.termsEl.classList.toggle("casting", this.broadcasting);
    this.renderTabs();
    return this.broadcasting;
  }

  private toggleMember(id: string) {
    if (this.group.has(id)) this.group.delete(id);
    else this.group.add(id);
    this.renderTabs();
  }

  // Start/stop logging the active session; returns a status line for the UI.
  // `plain` writes readable text with a timestamp per line instead of raw bytes.
  async toggleLog(plain = false): Promise<string> {
    const s = this.active;
    if (!s) return "no active session";
    if (this.logging.has(s.id)) {
      try {
        await invoke("log_stop", { id: s.id });
      } catch {
        /* session already gone */
      }
      this.logging.delete(s.id);
      this.renderTabs();
      return "logging stopped";
    }
    try {
      const path = await invoke<string>("log_start", { id: s.id, name: s.title, plain });
      this.logging.add(s.id);
      this.renderTabs();
      return `logging → ${path}`;
    } catch (e) {
      return `log error: ${e}`;
    }
  }

  route(id: string, data: Uint8Array) {
    this.sessions.get(id)?.write(data);
  }

  // The backend reports a session ended. Auto-reconnect only what dropped —
  // the policy (and why output alone must not reset the backoff) is in wire.ts.
  markClosed(id: string, exit: ExitInfo) {
    const s = this.sessions.get(id);
    if (!s || s.closed) return;
    s.markClosed();
    this.renderTabs();
    if (id === this.activeId) this.onActiveChange(s);
    if (!this.autoReconnect) return;
    const d = reconnectDecision({
      kind: s.spec.kind,
      exit,
      attempts: this.reconnectAttempts.get(id) ?? 0,
      established: s.established,
      uptimeMs: Date.now() - s.openedAt,
    });
    if (!d.retry) {
      this.reconnectAttempts.delete(id);
      if (d.reason) s.term.write(`\r\n\x1b[31m[${d.reason}]\x1b[0m\r\n`);
      return;
    }
    this.reconnectAttempts.set(id, d.attempt);
    s.term.write(`\r\n\x1b[2m[auto-reconnect in ${d.delayMs / 1000}s… (try ${d.attempt})]\x1b[0m\r\n`);
    setTimeout(() => {
      if (this.sessions.get(id)?.closed) void this.respawn(id);
    }, d.delayMs);
  }

  setAutoReconnect(on: boolean): boolean {
    this.autoReconnect = on;
    return this.autoReconnect;
  }

  get isAutoReconnect(): boolean {
    return this.autoReconnect;
  }

  // The active session, for the macro runner's expect/send loop.
  activeSession(): Session | null {
    return this.active;
  }

  // Jump the active terminal to the previous / next prompt (⌘↑ / ⌘↓).
  jumpPrompt(dir: 1 | -1) {
    this.active?.jumpPrompt(dir);
  }

  // Full scrollback of the active tab + a host label, for a config snapshot.
  activeSnapshot(): { host: string; text: string } | null {
    const s = this.active;
    if (!s) return null;
    const host = s.spec.kind === "ssh" || s.spec.kind === "tcp" ? s.spec.host : s.title;
    return { host, text: s.fullText() };
  }

  // Set the environment colour cue on the active tab, and re-render.
  setActiveEnv(env: Env) {
    this.active?.setEnv(env);
    if (this.active) this.syncMeta(this.active);
    this.renderTabs();
    this.changed();
  }

  private restoring = false;

  private changed() {
    if (!this.restoring) this.onChange?.();
  }

  // Serialize the open tabs + layout for workspace restore on next launch.
  snapshot(): Workspace {
    const ids = [...this.sessions.keys()];
    const tabs = ids.map((id) => {
      const s = this.sessions.get(id)!;
      return { spec: s.spec, title: s.title, env: s.env };
    });
    return {
      tabs,
      activeIndex: this.activeId ? ids.indexOf(this.activeId) : -1,
      split: this.split,
      secondaryIndex: this.secondaryId ? ids.indexOf(this.secondaryId) : null,
    };
  }

  // Reopen the tabs a previous session left behind. Local shells respawn; ssh/
  // serial reconnect (same as hitting ⟳). Returns the number restored.
  async restore(ws: Workspace): Promise<number> {
    if (!ws.tabs?.length) return 0;
    this.restoring = true;
    try {
      for (const t of ws.tabs) await this.open(t.spec, t.title, t.env ?? "");
      const ids = [...this.sessions.keys()];
      if (ws.split && ws.secondaryIndex != null && ids[ws.secondaryIndex]) {
        this.secondaryId = ids[ws.secondaryIndex];
        this.split = true;
      }
      const act = ws.activeIndex >= 0 ? ids[ws.activeIndex] : ids[ids.length - 1];
      if (act) this.activate(act);
      this.layout();
    } finally {
      this.restoring = false;
    }
    return ws.tabs.length;
  }

  setGuard(on: boolean) {
    this.guard = on;
  }

  // Decide what to do with a paste from tab `id`. Single-line pastes (one
  // command) always pass through. A multi-line paste with the guard on is held
  // for confirmation — the riskiest case being a config block fanned out to a
  // broadcast group of live routers.
  private paste(id: string, text: string) {
    // We bypass xterm's own paste normalization, so convert newlines to CR or
    // the device sees no line breaks and nothing executes.
    const payload = toCr(text);
    // Single-line (or guard off) goes straight through; a multi-line paste is
    // held for confirmation — worst case a config block fanned to live routers.
    if (!this.guard || !text.includes("\n")) {
      this.handleInput(id, payload);
      return;
    }
    const lineCount = text.replace(/\n$/, "").split("\n").length;
    const broadcasting = this.broadcasting && this.group.has(id);
    const targetCount = broadcasting
      ? [...this.group].filter((t) => this.sessions.has(t)).length
      : 1;
    this.requestPaste({
      text,
      lineCount,
      targetCount,
      device: this.sessions.get(id)?.device ?? "unknown",
      commit: () => this.handleInput(id, payload),
    });
  }

  private onDeviceDetected(id: string) {
    this.renderTabs();
    if (id === this.activeId) this.onActiveChange(this.sessions.get(id) ?? null);
  }

  // Spawn (or re-spawn) the backend for a session under its own id. Re-running
  // with the same id overwrites the dead Transport in the map, so reconnect
  // reuses the terminal and its id without re-binding anything.
  private async spawnBackend(s: Session) {
    s.fitResize();
    const { rows, cols } = s.term;
    const spec = s.spec;
    try {
      if (spec.kind === "local") {
        await invoke("pty_spawn", { id: s.id, rows, cols });
      } else if (spec.kind === "ssh") {
        await invoke("ssh_connect", {
          id: s.id,
          host: spec.host,
          user: spec.user,
          port: spec.port,
          legacy: spec.legacy,
          jump: spec.jump,
          credId: sshKey(spec), // backend injects a stored password if present
          rows,
          cols,
        });
      } else if (spec.kind === "tcp") {
        await invoke("tcp_connect", { id: s.id, host: spec.host, port: spec.port, telnet: spec.telnet, rows, cols });
      } else {
        const f = parseFraming(spec.framing ?? "8N1");
        if (!f) throw new Error(`bad serial framing "${spec.framing}" — use e.g. 8N1`);
        await invoke("serial_connect", {
          id: s.id,
          path: spec.path,
          baud: spec.baud,
          dataBits: f.dataBits,
          parity: f.parity,
          stopBits: f.stopBits,
          flowControl: spec.flow ?? "none",
        });
      }
    } catch (e) {
      s.term.write(`\r\n\x1b[31m${e}\x1b[0m\r\n`);
      s.markClosed();
      this.renderTabs(); // show the dead tab as closed, with its ⟳ reconnect
    }
  }

  async open(spec: Spec, title?: string, env: Env = "") {
    const id = newId();
    const s = new Session(id, spec, {
      onInput: (data) => this.handleInput(id, data),
      onPaste: (text) => this.paste(id, text),
      onDevice: () => this.onDeviceDetected(id),
      onLine: (line) => this.lineHandler?.(id, line),
    });
    if (title) s.title = title;
    if (env) s.setEnv(env);
    this.sessions.set(id, s);
    this.syncMeta(s);
    this.termsEl.appendChild(s.el);
    this.activate(id); // display it so fit() measures the real size
    await this.spawnBackend(s);
    s.focus();
    this.changed();
  }

  // Manual reconnect (⟳): a deliberate retry, so the failure count starts over.
  async reconnect(id: string) {
    this.activate(id);
    await this.reconnectQuietly(id);
  }

  // For a reconnect nobody clicked: it must not come to the front, or what is
  // being typed in another tab would go to this device.
  async reconnectQuietly(id: string) {
    this.reconnectAttempts.delete(id);
    await this.respawn(id);
  }

  private async respawn(id: string) {
    const s = this.sessions.get(id);
    if (!s) return;
    s.reopen();
    s.term.write("\r\n\x1b[2m[reconnecting…]\x1b[0m\r\n");
    await this.spawnBackend(s);
    this.renderTabs();
    if (id !== this.activeId) return;
    s.focus();
    this.onActiveChange(s);
  }

  setFontSize(px: number) {
    for (const s of this.sessions.values()) s.setFontSize(px);
  }

  // Send text (e.g. a snippet) to the active tab via the paste path — so a
  // multi-line body still hits the guard and fans out to a broadcast group.
  sendToActive(text: string) {
    const s = this.active;
    if (s) this.paste(s.id, text);
  }

  // Write raw text straight to the active tab (no guard, no broadcast) — the
  // macro runner's per-step send, which is deliberate and unattended.
  sendRawActive(text: string) {
    if (this.activeId) void invoke("pty_write", { id: this.activeId, data: text });
  }

  // Copilot context: the current selection if any, else recent scrollback.
  activeContext(lines = 40): string {
    const s = this.active;
    if (!s) return "";
    const sel = s.selection();
    return sel && sel.trim() ? sel : s.recentText(lines);
  }

  // Send raw text to every broadcast-group member (used by the dedicated
  // broadcast input bar). Falls back to the active tab if the group is empty.
  sendToGroup(text: string) {
    const targets = this.group.size ? [...this.group] : this.activeId ? [this.activeId] : [];
    for (const tid of targets) {
      if (this.sessions.has(tid)) void invoke("pty_write", { id: tid, data: text });
    }
  }

  // Rolling broadcast: send one line to the group a device at a time. Each
  // device must come back to a prompt without rejecting the line before the
  // next one gets it, so a bad command stops at the first device instead of
  // reaching all of them at once. Returns a summary for the status bar.
  async rollingSend(text: string, onProgress: (msg: string) => void): Promise<string> {
    const ids = [...this.sessions.keys()].filter((id) => this.group.has(id));
    if (ids.length === 0) return "rolling send: no tabs in the broadcast group";
    for (let i = 0; i < ids.length; i++) {
      const s = this.sessions.get(ids[i]);
      if (!s) continue;
      const where = `${s.title} (${i + 1}/${ids.length})`;
      if (s.closed) return `rolling send stopped: ${where} is closed — ${i} done, ${ids.length - i} not sent`;
      onProgress(`rolling send → ${where}…`);
      const out = await s.capture(text);
      const rest = ids.length - i - 1;
      if (out === null) {
        return `rolling send stopped: no prompt back from ${where} — ${rest} not sent`;
      }
      const err = findError(s.device, out);
      if (err) return `rolling send stopped at ${where}: ${err} — ${rest} not sent`;
    }
    return `rolling send: ${ids.length} device${ids.length === 1 ? "" : "s"} accepted the line`;
  }

  // Start logging the active session if it isn't already (for auto-log on open).
  async ensureLogging() {
    const s = this.active;
    if (s && !this.logging.has(s.id)) await this.toggleLog();
  }

  searchNext(q: string) {
    this.active?.findNext(q);
  }
  searchPrev(q: string) {
    this.active?.findPrevious(q);
  }
  clearSearch() {
    this.active?.clearSearch();
  }

  // Which sessions are on screen: the active one, plus the secondary in split.
  private visibleIds(): string[] {
    if (this.split && this.secondaryId && this.sessions.has(this.secondaryId)) {
      return this.activeId ? [this.activeId, this.secondaryId] : [this.secondaryId];
    }
    return this.activeId ? [this.activeId] : [];
  }

  // Apply the current layout: show the visible panes (flex side-by-side when
  // split), hide the rest, and fit each shown terminal.
  private layout() {
    const vis = this.visibleIds();
    const paned = vis.length > 1;
    this.termsEl.classList.toggle("split", paned);
    for (const [id, s] of this.sessions) {
      const show = vis.includes(id);
      s.el.style.display = show ? "block" : "none";
      s.el.classList.toggle("pane", paned && show);
      s.el.classList.toggle("pane-active", paned && id === this.activeId);
    }
    for (const id of vis) this.sessions.get(id)?.fitResize();
  }

  get isSplit(): boolean {
    return this.split && !!this.secondaryId;
  }

  // Move focus to the other pane (swaps active ↔ secondary).
  cyclePane() {
    if (this.isSplit && this.secondaryId) this.activate(this.secondaryId);
  }

  toggleSplit(): boolean {
    if (!this.split) {
      const other = [...this.sessions.keys()].find((id) => id !== this.activeId);
      if (!other) return false; // need a second tab to split with
      this.split = true;
      this.secondaryId = other;
    } else {
      this.split = false;
      this.secondaryId = null;
    }
    this.layout();
    this.renderTabs();
    this.changed();
    return this.split;
  }

  activate(id: string) {
    if (!this.sessions.has(id)) return;
    // In split, activating the secondary pane's tab swaps the two.
    if (this.split && id === this.secondaryId) {
      this.secondaryId = this.activeId;
    }
    this.activeId = id;
    this.layout();
    const s = this.sessions.get(id)!;
    s.focus();
    this.renderTabs();
    this.onActiveChange(s);
    this.changed();
  }

  async close(id: string) {
    const s = this.sessions.get(id);
    if (!s) return;
    try {
      await invoke("session_close", { id });
    } catch {
      /* already gone */
    }
    s.dispose();
    this.sessions.delete(id);
    this.group.delete(id);
    this.shared.delete(id);
    this.logging.delete(id); // the dropped Transport closes its own log file
    this.recording.delete(id);

    const wasActive = this.activeId === id;
    const next = afterClose({
      ids: [...this.sessions.keys(), id],
      active: this.activeId,
      secondary: this.secondaryId,
      closed: id,
    });
    this.secondaryId = next.secondary;
    this.split = this.split && next.secondary !== null;
    // Set activeId first so activate() doesn't treat the new active tab as the
    // secondary and swap them.
    this.activeId = next.active;
    if (wasActive && next.active) {
      this.activate(next.active);
    } else {
      this.layout();
      this.renderTabs();
      if (wasActive) this.onActiveChange(null);
    }
    this.reconnectAttempts.delete(id);
    this.changed();
  }

  fitActive() {
    for (const id of this.visibleIds()) this.sessions.get(id)?.fitResize();
  }

  isLogging(id: string): boolean {
    return this.logging.has(id);
  }

  isRecording(id: string): boolean {
    return this.recording.has(id);
  }

  // Start/stop an asciinema cast recording of the active session.
  async toggleCast(): Promise<string> {
    const s = this.active;
    if (!s) return "no active session";
    if (this.recording.has(s.id)) {
      try {
        await invoke("cast_stop", { id: s.id });
      } catch {
        /* already gone */
      }
      this.recording.delete(s.id);
      this.renderTabs();
      return "recording stopped";
    }
    try {
      const path = await invoke<string>("cast_start", {
        id: s.id,
        name: s.title,
        cols: s.term.cols,
        rows: s.term.rows,
      });
      this.recording.add(s.id);
      this.renderTabs();
      return `recording → ${path}`;
    } catch (e) {
      return `cast error: ${e}`;
    }
  }

  // Tell the backend what the control socket may know about this tab: its
  // label, environment tag (prod sends need confirmation), and whether it is
  // shared with the agent at all.
  private syncMeta(s: Session) {
    void invoke("session_meta", { id: s.id, label: s.title, env: s.env, agent: this.shared.has(s.id) });
  }

  // Share / unshare the active tab with the agent. Returns the new state, or
  // null if there is no active tab.
  toggleAgentShare(): boolean | null {
    const s = this.active;
    if (!s) return null;
    if (this.shared.has(s.id)) this.shared.delete(s.id);
    else this.shared.add(s.id);
    this.syncMeta(s);
    this.renderTabs();
    return this.shared.has(s.id);
  }

  get sharedCount(): number {
    return this.shared.size;
  }

  // The active tab's id and SSH parameters, for panels that ride its connection.
  activeSsh(): { via: string; host: string; user?: string; port?: number; legacy: boolean; jump?: string } | null {
    const s = this.active;
    if (!s || s.spec.kind !== "ssh") return null;
    const { host, user, port, legacy, jump } = s.spec;
    return { via: s.id, host, user, port, legacy, jump };
  }

  // Re-theme every open terminal after a light/dark toggle.
  applyTheme() {
    for (const s of this.sessions.values()) s.applyTheme();
  }

  private renderTabs() {
    this.tabsEl.innerHTML = "";
    for (const [id, s] of this.sessions) {
      const member = this.group.has(id);
      const tab = document.createElement("div");
      tab.className =
        "tab" +
        (id === this.activeId ? " active" : "") +
        (this.split && id === this.secondaryId ? " pane2" : "") +
        (s.closed ? " closed" : "") +
        (this.broadcasting && member ? " member" : "");

      // Drag to reorder.
      tab.setAttribute("role", "tab");
      tab.setAttribute("aria-selected", String(id === this.activeId));
      tab.addEventListener("click", () => this.activate(id));
      tab.draggable = true;
      tab.addEventListener("dragstart", () => {
        this.dragId = id;
      });
      tab.addEventListener("dragover", (e) => e.preventDefault());
      tab.addEventListener("drop", (e) => {
        e.preventDefault();
        if (this.dragId) this.reorder(this.dragId, id);
        this.dragId = null;
      });

      // Broadcast-membership dot — shown only while broadcasting.
      if (this.broadcasting) {
        const dot = document.createElement("button");
        dot.className = "tool" + (member ? " active" : "");
        dot.append(icon("cast"));
        dot.title = member ? "Receives broadcast — click to exclude" : "Excluded from broadcast — click to include";
        dot.addEventListener("click", (e) => {
          e.stopPropagation();
          this.toggleMember(id);
        });
        tab.appendChild(dot);
      }

      if (s.env) {
        const env = document.createElement("span");
        env.className = "dot env-" + s.env;
        env.title = `environment: ${s.env}`;
        tab.appendChild(env);
      }

      if (this.logging.has(id)) {
        const rec = document.createElement("span");
        rec.className = "tab-mark";
        rec.append(icon("log"));
        rec.title = "Logging to file";
        tab.appendChild(rec);
      }
      if (this.recording.has(id)) {
        const cst = document.createElement("span");
        cst.className = "tab-mark";
        cst.append(icon("rec"));
        cst.title = "Recording";
        tab.appendChild(cst);
      }

      if (this.shared.has(id)) {
        const ag = document.createElement("span");
        ag.className = "tab-mark";
        ag.textContent = "⇄";
        ag.title = "Shared with the agent (control socket)";
        tab.appendChild(ag);
      }

      if (s.device !== "unknown") {
        const dev = document.createElement("span");
        dev.className = "tab-dev dev-" + s.device;
        dev.textContent = deviceShort(s.device);
        tab.appendChild(dev);
      }

      const label = document.createElement("span");
      label.className = "tab-label";
      label.textContent = s.title;
      // Double-click to rename.
      label.addEventListener("dblclick", (e) => {
        e.stopPropagation();
        const input = document.createElement("input");
        input.className = "tab-rename";
        input.value = s.title;
        label.replaceWith(input);
        input.addEventListener("click", (ev) => ev.stopPropagation()); // else the tab re-renders
        input.focus();
        input.select();
        const commit = () => this.rename(id, input.value);
        input.addEventListener("keydown", (ev) => {
          if (ev.key === "Enter") commit();
          else if (ev.key === "Escape") this.renderTabs();
        });
        input.addEventListener("blur", commit);
      });

      tab.appendChild(label);

      if (s.closed) {
        const rc = document.createElement("button");
        rc.className = "tool";
        rc.append(icon("refresh"));
        rc.title = "Reconnect";
        rc.addEventListener("click", (e) => {
          e.stopPropagation();
          void this.reconnect(id);
        });
        tab.appendChild(rc);
      }

      const x = document.createElement("button");
      x.className = "tool tab-close";
      x.append(icon("close"));
      x.title = "Close tab";
      x.addEventListener("click", (e) => {
        e.stopPropagation();
        void this.close(id);
      });
      tab.appendChild(x);
      this.tabsEl.appendChild(tab);
    }
    // Rebuilding resets the strip's scroll; keep the active tab in view.
    this.tabsEl.querySelector(".tab.active")?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }
}
