import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebglAddon } from "@xterm/addon-webgl";
import { invoke } from "@tauri-apps/api/core";
import type { Spec } from "./types";
import { specTitle } from "./types";
import { highlight, isHighlight } from "./highlight";

// One live tab: its own xterm instance in its own container div. The manager
// shows exactly one container at a time.
export class Session {
  readonly id: string;
  readonly spec: Spec;
  readonly title: string;
  readonly term: Terminal;
  readonly el: HTMLDivElement;
  private readonly fit: FitAddon;
  // Streaming decoder so a multi-byte char split across reads is handled, and
  // so highlighting (which needs text) can toggle without resetting state.
  private readonly decoder = new TextDecoder();
  closed = false;

  // `onInput` lets the manager fan a tab's keystrokes out to a broadcast group
  // instead of writing only to this session. Resize stays per-tab (not cast).
  constructor(id: string, spec: Spec, onInput: (data: string) => void) {
    this.id = id;
    this.spec = spec;
    this.title = specTitle(spec);

    this.el = document.createElement("div");
    this.el.className = "term";

    this.term = new Terminal({
      fontFamily: '"SF Mono", Menlo, monospace',
      fontSize: 13,
      cursorBlink: true,
      theme: { background: "#0b0e14", foreground: "#c5c8c6", cursor: "#c5c8c6" },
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
    this.term.onData((data) => onInput(data));
    this.term.onResize(({ rows, cols }) =>
      void invoke("pty_resize", { id: this.id, rows, cols })
    );
  }

  write(bytes: Uint8Array) {
    const text = this.decoder.decode(bytes, { stream: true });
    this.term.write(isHighlight() ? highlight(text) : text);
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
