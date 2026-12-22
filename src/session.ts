import { Terminal } from "@xterm/xterm";
import type { IMarker } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebglAddon } from "@xterm/addon-webgl";
import { SearchAddon } from "@xterm/addon-search";
import { invoke } from "@tauri-apps/api/core";
import type { Spec, Env } from "./types";
import { specTitle } from "./types";
import { highlight, isHighlight } from "./highlight";
import type { Device } from "./detect";
import { detectPrompt, ansiStripper, currentLine, lineAbove } from "./detect";
import { atPager } from "./capture";
import { termTheme } from "./theme";
import { shortcutFor, IS_MAC } from "./keys";

export interface SessionHooks {
  // Keystrokes — the manager may fan these out to a broadcast group.
  onInput: (data: string) => void;
  // A paste (⌘V or right-click). The manager applies the paste-guard and
  // sends it (normalizing newlines); the terminal's own paste is suppressed.
  onPaste: (text: string) => void;
  // The detected device type changed.
  onDevice: (device: Device) => void;
  // A complete line of output (ANSI stripped) — the manager runs triggers on it.
  onLine?: (line: string) => void;
}

// A pending expect() from a running macro: resolves when the accumulated recent
// output matches `re`, or on timeout.
interface Waiter {
  re: RegExp;
  resolve: (matched: boolean) => void;
  timer: ReturnType<typeof setTimeout>;
}

// One live tab: its own xterm instance in its own container div. The manager
// shows exactly one container at a time.
export class Session {
  readonly id: string;
  spec: Spec;
  title: string;
  readonly term: Terminal;
  readonly el: HTMLDivElement;
  device: Device = "unknown";

  private readonly fit: FitAddon;
  private readonly search: SearchAddon;
  private readonly onDevice: (device: Device) => void;
  private readonly onLine?: (line: string) => void;
  private readonly decoder = new TextDecoder();
  private tail = "";
  private lineBuf = ""; // incomplete trailing line, for onLine
  private expectBuf = ""; // rolling recent output, for macro waitFor
  private waiters: Waiter[] = [];
  private marks: IMarker[] = []; // prompt lines, for ⌘↑/⌘↓ jump
  private lastMarkLine = -1;
  env: Env = "";
  closed = false;
  // For the auto-reconnect decision: when this connection was spawned, and
  // whether a prompt was ever seen on it (i.e. it really came up).
  openedAt = Date.now();
  established = false;
  private strip = ansiStripper();
  private unacked = 0; // rendered bytes not yet reported to the backend
  // An in-flight capture(): output accumulates until a prompt follows a pause.
  private cap: {
    buf: string;
    quiet?: ReturnType<typeof setTimeout>;
    deadline: ReturnType<typeof setTimeout>;
    done: (out: string | null) => void;
  } | null = null;

  private lastCapture: Promise<unknown> = Promise.resolve();

  constructor(id: string, spec: Spec, hooks: SessionHooks) {
    this.id = id;
    this.spec = spec;
    this.title = specTitle(spec);
    this.onDevice = hooks.onDevice;
    this.onLine = hooks.onLine;

    this.el = document.createElement("div");
    this.el.className = "term";

    this.term = new Terminal({
      fontFamily: '"SF Mono", Menlo, monospace',
      fontSize: currentFontSize(),
      cursorBlink: true,
      theme: termTheme(),
    });
    this.fit = new FitAddon();
    this.search = new SearchAddon();
    this.term.loadAddon(this.fit);
    this.term.loadAddon(this.search);
    this.term.open(this.el);
    try {
      this.term.loadAddon(new WebglAddon());
    } catch {
      // No WebGL — xterm falls back to the canvas renderer.
    }

    // Let app shortcuts through: without this xterm consumes Ctrl+Shift+T etc.
    // on Windows/Linux before the document handler sees them.
    this.term.attachCustomKeyEventHandler((e) => e.type !== "keydown" || !shortcutFor(e, IS_MAC));
    this.term.onData((data) => hooks.onInput(data));
    this.term.onResize(({ rows, cols }) =>
      void invoke("pty_resize", { id: this.id, rows, cols })
    );

    // Copy on select — the usual terminal reflex.
    this.term.onSelectionChange(() => {
      const sel = this.term.getSelection();
      if (sel) void navigator.clipboard?.writeText(sel).catch(() => {});
    });

    this.followOutput();

    // ⌘V paste: intercept before xterm so the guard can confirm.
    this.el.addEventListener(
      "paste",
      (e) => {
        const text = e.clipboardData?.getData("text") ?? "";
        e.preventDefault();
        e.stopPropagation();
        if (text) hooks.onPaste(text);
      },
      true
    );
    // Right-click paste.
    this.el.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      void navigator.clipboard
        ?.readText()
        .then((t) => {
          if (t) hooks.onPaste(t);
        })
        .catch(() => {});
    });
  }

  write(bytes: Uint8Array) {
    const text = this.decoder.decode(bytes, { stream: true });
    // Report progress once xterm has actually parsed the chunk — the backend
    // pauses a flooding session until the terminal catches up (transport.rs).
    this.term.write(isHighlight() ? highlight(text) : text, () => {
      this.unacked += bytes.length;
      if (this.unacked >= 65536) {
        void invoke("pty_ack", { id: this.id, n: this.unacked });
        this.unacked = 0;
      }
    });
    const clean = this.strip(text);
    this.sniff(clean);
    this.feedLines(clean);
  }

  // Accumulate stripped output: emit each complete line to onLine (triggers),
  // and feed a rolling window to any macro waiters.
  private feedLines(clean: string) {
    if (this.cap) {
      this.cap.buf += clean;
      clearTimeout(this.cap.quiet);
      this.cap.quiet = setTimeout(() => this.capSettled(), Session.CAPTURE_QUIET_MS);
    }
    if (this.waiters.length) {
      this.expectBuf = (this.expectBuf + clean).slice(-8192);
      this.waiters = this.waiters.filter((w) => {
        w.re.lastIndex = 0;
        if (!w.re.test(this.expectBuf)) return true;
        clearTimeout(w.timer);
        w.resolve(true);
        return false;
      });
    }
    if (!this.onLine) return;
    this.lineBuf += clean;
    let nl: number;
    while ((nl = this.lineBuf.indexOf("\n")) >= 0) {
      const line = this.lineBuf.slice(0, nl).replace(/\r$/, "");
      this.lineBuf = this.lineBuf.slice(nl + 1);
      if (line) this.onLine(line);
    }
    if (this.lineBuf.length > 4096) this.lineBuf = this.lineBuf.slice(-4096);
  }

  private static readonly CAPTURE_QUIET_MS = 900;

  // Type into this session only (no broadcast, no paste-guard).
  send(text: string) {
    void invoke("pty_write", { id: this.id, data: text });
  }

  // Send one command and collect everything the device prints until it is back
  // at a prompt. "Back at a prompt" = output has paused and the last line is a
  // recognised prompt; a pager in between is answered with a space. Resolves
  // null if no prompt shows up in time (or the session closes). The echoed
  // command and the final prompt are still in the text — see cleanCapture().
  // Captures of one session run one after the other.
  capture(cmd: string, timeoutMs = 30000): Promise<string | null> {
    const mine = this.lastCapture.then(() => this.captureNow(cmd, timeoutMs));
    this.lastCapture = mine;
    return mine;
  }

  private captureNow(cmd: string, timeoutMs: number): Promise<string | null> {
    if (this.cap || this.closed) return Promise.resolve(null);
    return new Promise((resolve) => {
      const done = (out: string | null) => {
        if (!this.cap) return;
        clearTimeout(this.cap.quiet);
        clearTimeout(this.cap.deadline);
        this.cap = null;
        resolve(out);
      };
      this.cap = { buf: "", done, deadline: setTimeout(() => done(null), timeoutMs) };
      this.send(cmd + "\r");
    });
  }

  private capSettled() {
    const c = this.cap;
    if (!c) return;
    const last = currentLine(c.buf);
    if (atPager(last)) {
      this.send(" ");
    } else if (detectPrompt(last, lineAbove(c.buf)) && c.buf.includes("\n")) {
      c.done(c.buf);
    }
    // otherwise: still mid-output, or a prompt we don't recognise — keep
    // waiting until more arrives or the deadline passes
  }

  // Resolve true when recent output matches `re`, false on timeout. Used by the
  // macro runner to gate each step on the device's prompt/response.
  waitFor(re: RegExp, timeoutMs: number): Promise<boolean> {
    this.expectBuf = "";
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.waiters = this.waiters.filter((x) => x.resolve !== resolve);
        resolve(false);
      }, timeoutMs);
      this.waiters.push({ re, resolve, timer });
    });
  }

  // Send raw keys and return what came back once `until` matches, null on timeout.
  async exchange(data: string, until: RegExp, timeoutMs: number): Promise<string | null> {
    const hit = this.waitFor(until, timeoutMs);
    this.send(data);
    return (await hit) ? this.expectBuf : null;
  }

  get cols(): number {
    return this.term.cols;
  }

  applyTheme() {
    this.term.options.theme = termTheme();
  }

  // The last `lines` of the scrollback as plain text — context for the copilot.
  recentText(lines = 40): string {
    const buf = this.term.buffer.active;
    const total = buf.length;
    const out: string[] = [];
    for (let i = Math.max(0, total - lines); i < total; i++) {
      const line = buf.getLine(i);
      if (line) out.push(line.translateToString(true));
    }
    return out.join("\n").replace(/\n+$/, "");
  }

  selection(): string {
    return this.term.getSelection();
  }

  setFontSize(px: number) {
    this.term.options.fontSize = px;
    this.fitResize();
  }

  findNext(query: string) {
    this.search.findNext(query);
  }
  findPrevious(query: string) {
    this.search.findPrevious(query);
  }
  clearSearch() {
    this.search.clearDecorations();
  }

  // Mark a session as live again (used by reconnect).
  reopen() {
    this.closed = false;
    this.openedAt = Date.now();
    this.established = false;
    this.unacked = 0;
    this.device = "unknown";
    this.tail = "";
    this.strip = ansiStripper();
    this.lineBuf = "";
    for (const m of this.marks) m.dispose();
    this.marks = [];
    this.lastMarkLine = -1;
    this.cancelWaiters();
  }

  // Resolve any pending macro waiters as failed (session gone / reconnecting).
  cancelWaiters() {
    this.cap?.done(null);
    for (const w of this.waiters) {
      clearTimeout(w.timer);
      w.resolve(false);
    }
    this.waiters = [];
  }

  private sniff(clean: string) {
    this.tail = (this.tail + clean).slice(-256);
    const d = detectPrompt(currentLine(this.tail), lineAbove(this.tail));
    if (d) {
      this.established = true;
      this.markPrompt(); // a prompt == a command boundary worth jumping to
      if (d !== this.device) {
        this.device = d;
        this.onDevice(d);
      }
    }
  }

  // Drop a marker at the current prompt line (deduped per line); cap the count
  // so a long session doesn't accumulate unbounded markers.
  private markPrompt() {
    const buf = this.term.buffer.active;
    const abs = buf.baseY + buf.cursorY;
    if (abs === this.lastMarkLine) return;
    this.lastMarkLine = abs;
    const m = this.term.registerMarker(0);
    if (m) {
      this.marks.push(m);
      if (this.marks.length > 300) this.marks.shift()?.dispose();
    }
  }

  // Scroll to the previous (-1) / next (+1) prompt relative to the viewport top.
  jumpPrompt(dir: 1 | -1) {
    const top = this.term.buffer.active.viewportY;
    const lines = this.marks
      .map((m) => m.line)
      .filter((l) => l >= 0)
      .sort((a, b) => a - b);
    const target = dir < 0 ? [...lines].reverse().find((l) => l < top) : lines.find((l) => l > top);
    if (target !== undefined) this.term.scrollToLine(target);
  }

  // The entire scrollback as plain text — a config snapshot source.
  fullText(): string {
    const buf = this.term.buffer.active;
    const out: string[] = [];
    for (let i = 0; i < buf.length; i++) {
      const line = buf.getLine(i);
      if (line) out.push(line.translateToString(true));
    }
    return out.join("\n").replace(/\n+$/, "");
  }

  // Apply the environment colour cue (prod/lab/staging) as a class on the pane.
  setEnv(env: Env) {
    this.env = env;
    this.el.classList.remove("env-prod", "env-lab", "env-staging");
    if (env) this.el.classList.add("env-" + env);
  }

  markClosed() {
    if (this.closed) return;
    this.closed = true;
    this.cancelWaiters(); // a pending capture/expect can't succeed now — fail it fast
    this.term.write("\r\n\x1b[2m[session closed]\x1b[0m\r\n");
  }

  fitResize() {
    // Minimised or hidden: fitting to a zero-sized box would shrink the remote
    // terminal to nothing and re-wrap its output for good.
    if (this.el.clientWidth < 40 || this.el.clientHeight < 20) return;
    try {
      this.fit.fit();
    } catch {
      /* not laid out yet */
    }
  }

  // xterm takes every scroll of its viewport for the user's, but the browser also
  // scrolls it by itself: it clamps the position when the window grows. That left
  // the prompt out of view. So: if the end was in view and nobody touched the
  // wheel or the scrollbar, go back to the end.
  private followOutput() {
    let touched = 0;
    let atEnd = true;
    const now = () => (touched = Date.now());
    this.el.addEventListener("wheel", now, { capture: true, passive: true });
    this.el.addEventListener("mouseup", now, true);
    this.el.addEventListener("keydown", now, true);
    const viewport = this.el.querySelector(".xterm-viewport");
    viewport?.addEventListener("mousedown", () => (touched = Infinity)); // scrollbar drag
    this.el.addEventListener("scroll", () => {
      const b = this.term.buffer.active;
      atEnd = b.viewportY === b.baseY;
    }, true); // before xterm's own handler
    viewport?.addEventListener("scroll", () => { // after it
      if (atEnd && Date.now() - touched > 250) this.term.scrollToBottom();
    });
  }

  focus() {
    this.term.focus();
  }

  dispose() {
    this.cancelWaiters();
    this.term.dispose();
    this.el.remove();
  }
}

// --- shared font size (⌘+/−), persisted ---

let fontSize = 13;
try {
  const v = parseInt(localStorage.getItem("ferrule-font") || "", 10);
  if (Number.isInteger(v) && v >= 8 && v <= 28) fontSize = v;
} catch {
  /* ignore */
}

export function currentFontSize(): number {
  return fontSize;
}

export function setGlobalFontSize(px: number): number {
  fontSize = Math.max(8, Math.min(28, px));
  try {
    localStorage.setItem("ferrule-font", String(fontSize));
  } catch {
    /* ignore */
  }
  return fontSize;
}
