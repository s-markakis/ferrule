import { invoke } from "@tauri-apps/api/core";
import { Session } from "./session";
import type { Spec } from "./types";
import { sshKey } from "./types";

function newId(): string {
  try {
    return crypto.randomUUID();
  } catch {
    return "s-" + Math.random().toString(36).slice(2) + Date.now().toString(36);
  }
}

// Owns the live tabs: creation, switching, closing, and routing backend output
// to the tab that owns it. Insertion order (Map) is tab order.
export class SessionManager {
  private sessions = new Map<string, Session>();
  private activeId: string | null = null;

  constructor(
    private readonly termsEl: HTMLElement,
    private readonly tabsEl: HTMLElement,
    private readonly onActiveChange: (s: Session | null) => void
  ) {}

  get active(): Session | null {
    return this.activeId ? this.sessions.get(this.activeId) ?? null : null;
  }

  route(id: string, data: Uint8Array) {
    this.sessions.get(id)?.write(data);
  }

  markClosed(id: string) {
    this.sessions.get(id)?.markClosed();
    this.renderTabs();
  }

  async open(spec: Spec) {
    const id = newId();
    const s = new Session(id, spec);
    this.sessions.set(id, s);
    this.termsEl.appendChild(s.el);
    this.activate(id); // display it so fit() measures the real size

    s.fitResize();
    const { rows, cols } = s.term;
    try {
      if (spec.kind === "local") {
        await invoke("pty_spawn", { id, rows, cols });
      } else if (spec.kind === "ssh") {
        await invoke("ssh_connect", {
          id,
          host: spec.host,
          user: spec.user,
          port: spec.port,
          legacy: spec.legacy,
          credId: sshKey(spec), // backend injects a stored password if present
          rows,
          cols,
        });
      } else {
        await invoke("serial_connect", { id, path: spec.path, baud: spec.baud });
      }
    } catch (e) {
      s.term.write(`\r\n\x1b[31m${e}\x1b[0m\r\n`);
      s.markClosed();
    }
    s.focus();
  }

  activate(id: string) {
    if (!this.sessions.has(id)) return;
    this.activeId = id;
    for (const [sid, s] of this.sessions) {
      s.el.style.display = sid === id ? "block" : "none";
    }
    const s = this.sessions.get(id)!;
    s.fitResize();
    s.focus();
    this.renderTabs();
    this.onActiveChange(s);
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

    if (this.activeId === id) {
      const next = [...this.sessions.keys()].pop() ?? null;
      this.activeId = next;
      if (next) {
        this.activate(next);
      } else {
        this.renderTabs();
        this.onActiveChange(null);
      }
    } else {
      this.renderTabs();
    }
  }

  fitActive() {
    this.active?.fitResize();
  }

  private renderTabs() {
    this.tabsEl.innerHTML = "";
    for (const [id, s] of this.sessions) {
      const tab = document.createElement("div");
      tab.className =
        "tab" + (id === this.activeId ? " active" : "") + (s.closed ? " closed" : "");

      const label = document.createElement("span");
      label.className = "tab-label";
      label.textContent = s.title;
      label.addEventListener("click", () => this.activate(id));

      const x = document.createElement("button");
      x.className = "tab-close";
      x.textContent = "×";
      x.title = "close tab";
      x.addEventListener("click", (e) => {
        e.stopPropagation();
        void this.close(id);
      });

      tab.appendChild(label);
      tab.appendChild(x);
      this.tabsEl.appendChild(tab);
    }
  }
}
