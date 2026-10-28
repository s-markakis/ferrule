import { invoke } from "@tauri-apps/api/core";

// Console pane over the netssh broker daemon. Sessions here are the same live
// sessions golem drives through netssh's MCP server — human and agent meet on
// one session. Command-oriented (run → cleaned output), not a raw PTY.

interface NSession {
  sid: string;
  host: string;
  user: string;
  vendor: string;
  prompt: string;
  alive: boolean;
}

let selected: string | null = null;
const $ = (id: string) => document.getElementById(id)!;

function status(msg: string) {
  $("bridgeStatus").textContent = msg;
}

function appendOut(text: string) {
  const pre = $("bridgeOut");
  pre.textContent += text;
  pre.scrollTop = pre.scrollHeight;
}

function renderSessions(list: NSession[]) {
  const el = $("bridgeSessions");
  el.innerHTML = "";
  if (list.length === 0) {
    const d = document.createElement("div");
    d.className = "tree-empty";
    d.textContent = "no netssh sessions";
    el.appendChild(d);
    return;
  }
  for (const s of list) {
    const row = document.createElement("div");
    row.className = "bridge-row" + (s.sid === selected ? " sel" : "") + (s.alive ? "" : " dead");
    row.textContent = `${s.sid}  ${s.user}@${s.host}  ·  ${s.vendor}`;
    row.title = s.prompt || "";
    row.addEventListener("click", () => {
      selected = s.sid;
      renderSessions(list);
      status(`→ ${s.sid}  ${s.prompt}`);
    });
    el.appendChild(row);
  }
}

async function refresh() {
  const up = await invoke<boolean>("netssh_up");
  if (!up) {
    renderSessions([]);
    status("netssh daemon not running — open a session via the netssh CLI first");
    return;
  }
  try {
    const resp = await invoke<{ sessions?: NSession[] }>("netssh_sessions");
    const list = resp.sessions ?? [];
    renderSessions(list);
    status(`daemon up · ${list.length} session(s) — shared with golem`);
  } catch (e) {
    status(`${e}`);
  }
}

async function run() {
  const input = $("bridgeCmd") as HTMLInputElement;
  const cmd = input.value;
  if (!selected) {
    status("select a session first");
    return;
  }
  if (!cmd.trim()) return;
  input.value = "";
  appendOut(`\n$ ${cmd}\n`);
  try {
    const r = await invoke<{
      output?: string;
      prompt?: string;
      mutating?: boolean;
      awaiting_input?: boolean;
    }>("netssh_run", { sid: selected, cmd });
    appendOut((r.output ?? "").replace(/\s+$/, "") + "\n");
    if (r.awaiting_input) {
      status("⚠ device is awaiting input (confirmation) — answer via netssh send-raw");
    } else {
      status(`${r.prompt ?? ""}${r.mutating ? "  · mutating" : ""}`);
    }
  } catch (e) {
    appendOut(`! ${e}\n`);
  }
}

export function openBridge() {
  $("bridgeModal").classList.remove("hidden");
  void refresh();
}

function close() {
  $("bridgeModal").classList.add("hidden");
}

export function initBridge() {
  $("bridgeClose").addEventListener("click", close);
  $("bridgeRefresh").addEventListener("click", () => void refresh());
  $("bridgeRun").addEventListener("click", () => void run());
  ($("bridgeCmd") as HTMLInputElement).addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      void run();
    }
  });
}
