import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebglAddon } from "@xterm/addon-webgl";
import { invoke } from "@tauri-apps/api/core";
import type { Spec } from "./types";
import { specTitle } from "./types";
import { highlight, isHighlight } from "./highlight";
import type { Device } from "./detect";
import { detectPrompt, stripAnsi } from "./detect";
import { termTheme } from "./theme";

export interface SessionHooks {
  // Keystrokes — the manager may fan these out to a broadcast group.
  onInput: (data: string) => void;
  // A paste; return true if it was intercepted (the guard will handle it) so
  // the terminal's own paste is suppressed.
  onPaste: (text: string) => boolean;
  // The detected device type changed.
  onDevice: (device: Device) => void;
}

// One live tab: its own xterm instance in its own container div. The manager
// shows exactly one container at a time.
export class Session {
  readonly id: string;
  readonly spec: Spec;
  readonly title: string;
  readonly term: Terminal;
  readonly el: HTMLDivElement;
  device: Device = "unknown";

  private readonly fit: FitAddon;
  private readonly onDevice: (device: Device) => void;
  // Streaming decoder so a multi-byte char split across reads is handled, and
  // so highlighting (which needs text) can toggle without resetting state.
  private readonly decoder = new TextDecoder();
  // Rolling tail of clean output, for prompt detection on the current line.
  private tail = "";
  closed = false;

  constructor(id: string, spec: Spec, hooks: SessionHooks) {
    this.id = id;
    this.spec = spec;
    this.title = specTitle(spec);
    this.onDevice = hooks.onDevice;

    this.el = document.createElement("div");
    this.el.className = "term";

    this.term = new Terminal({
      fontFamily: '"SF Mono", Menlo, monospace',
      fontSize: 13,
      cursorBlink: true,
      theme: termTheme(),
    });
    this.fit = new FitAddon();
    this.term.loadAddon(this.fit);
    this.term.open(this.el);
    try {
      this.term.loadAddon(new WebglAddon());
    } catch {
      // No WebGL — xterm falls back to the canvas renderer.
    }

    // Keystrokes go through the manager (which may broadcast them); size
    // changes are tagged with this tab's id and sent straight through.
    this.term.onData((data) => hooks.onInput(data));
    this.term.onResize(({ rows, cols }) =>
      void invoke("pty_resize", { id: this.id, rows, cols })
    );

    // Capture paste before xterm sees it, so the guard can confirm a risky
    // multi-line paste. If intercepted, the guard re-sends through onInput.
    this.el.addEventListener(
      "paste",
      (e) => {
        const text = e.clipboardData?.getData("text") ?? "";
        if (text && hooks.onPaste(text)) {
          e.preventDefault();
          e.stopPropagation();
        }
      },
      true
    );
  }

  write(bytes: Uint8Array) {
    const text = this.decoder.decode(bytes, { stream: true });
    this.term.write(isHighlight() ? highlight(text) : text);
    this.sniff(text);
  }

  // Re-read the theme from CSS variables (after a light/dark toggle).
  applyTheme() {
    this.term.options.theme = termTheme();
  }

  private sniff(text: string) {
    this.tail = (this.tail + stripAnsi(text)).slice(-256);
    const line = this.tail.slice(this.tail.lastIndexOf("\n") + 1);
    const d = detectPrompt(line);
    if (d && d !== this.device) {
      this.device = d;
      this.onDevice(d);
    }
  }

  markClosed() {
    if (this.closed) return;
    this.closed = true;
    this.term.write("\r\n\x1b[2m[session closed]\x1b[0m\r\n");
  }

  // Fit only measures correctly while the container is displayed; the manager
  // calls this after making the tab active.
  fitResize() {
    try {
      this.fit.fit();
    } catch {
      /* not laid out yet */
    }
  }

  focus() {
    this.term.focus();
  }

  dispose() {
    this.term.dispose();
    this.el.remove();
  }
}
