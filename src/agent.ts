import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { PaletteCommand } from "./palette";

// Agent access: whether an external agent (Claude Code, through the control
// socket and its MCP bridge) may see and type into tabs. Off at every launch.
// When on, only tabs shared one by one are visible; sending is a further
// switch; and a send to a tab tagged prod waits for a yes in this window.
// The policy itself is enforced in the backend (control.rs) — this is the UI.
export type AgentMode = "off" | "read" | "send";

const ORDER: AgentMode[] = ["off", "read", "send"];
const LABEL: Record<AgentMode, string> = {
  off: "off",
  read: "read-only",
  send: "read + send",
};

let mode: AgentMode = "off";

export function agentMode(): AgentMode {
  return mode;
}

// The next mode in the off → read-only → read+send → off cycle.
export function nextMode(m: AgentMode): AgentMode {
  return ORDER[(ORDER.indexOf(m) + 1) % ORDER.length];
}

async function setMode(m: AgentMode) {
  await invoke("agent_set", { enabled: m !== "off", send: m === "send" });
  mode = m;
}

interface ConfirmReq {
  req: number;
  id: string;
  label: string;
  data: string;
}

// Show what the agent wants to type into a prod tab, and answer the backend.
// Dismissing, or not answering within the backend's timeout, declines.
function confirmSend(c: ConfirmReq) {
  const modal = document.createElement("div");
  modal.className = "modal";
  const box = document.createElement("div");
  box.className = "modal-box";
  const h = document.createElement("div");
  h.className = "modal-title";
  h.textContent = "Agent wants to type into a PROD session";
  const info = document.createElement("div");
  info.className = "modal-info danger";
  info.textContent = `→ ${c.label || c.id}`;
  const pre = document.createElement("pre");
  pre.className = "modal-preview";
  // Make control characters visible: what looks like one line may carry more.
  pre.textContent = c.data.replace(/\r/g, "⏎\n").replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "�");
  const actions = document.createElement("div");
  actions.className = "modal-actions";
  const deny = document.createElement("button");
  deny.textContent = "Decline";
  const allow = document.createElement("button");
  allow.textContent = "Send";
  allow.className = "danger";
  actions.append(deny, allow);
  box.append(h, info, pre, actions);
  modal.appendChild(box);
  document.body.appendChild(modal);

  let answered = false;
  const answer = (ok: boolean) => {
    if (answered) return;
    answered = true;
    modal.remove();
    void invoke("agent_confirm", { req: c.req, allow: ok });
  };
  deny.addEventListener("click", () => answer(false));
  allow.addEventListener("click", () => answer(true));
  // The backend gives up (declines) after 60s; don't leave a stale prompt up.
  setTimeout(() => answer(false), 60_000);
  deny.focus();
}

export interface AgentDeps {
  status: (msg: string) => void;
  // Share / unshare the active tab; null when there is none.
  toggleShare: () => boolean | null;
  refresh: () => void; // re-render anything that shows the mode
}

let deps: AgentDeps;

export function initAgent(d: AgentDeps) {
  deps = d;
  void listen<ConfirmReq>("agent://confirm", (e) => confirmSend(e.payload));
  void invoke<{ enabled: boolean; send: boolean }>("agent_state").then((s) => {
    mode = !s.enabled ? "off" : s.send ? "send" : "read";
    deps.refresh();
  });
}

export function agentCommands(): PaletteCommand[] {
  const next = nextMode(mode);
  return [
    {
      title: `Agent access: ${LABEL[mode]} → ${LABEL[next]}`,
      hint: "control socket",
      run: () =>
        void setMode(next).then(() => {
          deps.status(
            next === "off"
              ? "agent access off"
              : `agent access ${LABEL[next]} — only tabs you share are visible to it`
          );
          deps.refresh();
        }),
    },
    {
      title: "Agent: share / unshare active tab",
      run: () => {
        const on = deps.toggleShare();
        if (on === null) deps.status("no active tab to share");
        else if (!on) deps.status("tab no longer shared with the agent");
        else deps.status(mode === "off" ? "tab shared — agent access is still off" : "tab shared with the agent");
        deps.refresh();
      },
    },
  ];
}
