import { invoke } from "@tauri-apps/api/core";

// A trigger fires when a line of session output matches `pattern`. Reuses the
// same idea as keyword highlighting, but acts instead of just colouring —
// `alert` surfaces a notice (useful watching a slow reload for "%LINK…UP"), and
// `stopcast` halts an active broadcast the moment one target errors, so a bad
// config push doesn't fan out to every router in the group.
export interface Trigger {
  pattern: string; // regex
  action: "alert" | "stopcast";
}

let triggers: Trigger[] = [];
let compiled: { re: RegExp; t: Trigger }[] = [];
let notify: (msg: string) => void = () => {};
let stopBroadcast: () => boolean = () => false; // true if a broadcast was running

const $ = (id: string) => document.getElementById(id)!;
const status = (m: string) => ($("trigStatus").textContent = m);

function compile() {
  compiled = [];
  for (const t of triggers) {
    try {
      compiled.push({ re: new RegExp(t.pattern), t });
    } catch {
      /* skip an invalid pattern rather than break the whole line path */
    }
  }
}

// Pure matcher — which triggers fire on a line (for tests + the line handler).
export function matchTriggers(line: string): Trigger[] {
  const out: Trigger[] = [];
  for (const c of compiled) {
    c.re.lastIndex = 0;
    if (c.re.test(line)) out.push(c.t);
  }
  return out;
}

// Called by the manager for each complete output line of any session.
export function runLine(label: string, line: string) {
  for (const t of matchTriggers(line)) {
    const stopped = t.action === "stopcast" && stopBroadcast();
    notify(triggerNotice(t, label, stopped));
  }
}

// The status line for a fired trigger. Only claims a broadcast was stopped if
// one was actually running.
export function triggerNotice(t: Trigger, label: string, stopped: boolean): string {
  return `⚠ trigger /${t.pattern}/ @ ${label}${stopped ? " — broadcast stopped" : ""}`;
}

async function load() {
  try {
    const raw = await invoke<string>("blob_load", { key: "triggers" });
    triggers = raw ? JSON.parse(raw) : [];
  } catch (e) {
    status(`load failed: ${e}`);
    triggers = [];
  }
  compile();
  render();
}

async function persist() {
  compile();
  try {
    await invoke("blob_save", { key: "triggers", data: JSON.stringify(triggers) });
  } catch (e) {
    status(`save failed: ${e}`);
  }
}

function render() {
  const list = $("trigList");
  list.innerHTML = "";
  if (triggers.length === 0) {
    const e = document.createElement("div");
    e.className = "tree-empty";
    e.textContent = "no triggers yet";
    list.appendChild(e);
    return;
  }
  for (const t of triggers) {
    const row = document.createElement("div");
    row.className = "snip-row";

    const name = document.createElement("span");
    name.className = "snip-name";
    name.textContent = "/" + t.pattern + "/";
    const tag = document.createElement("span");
    tag.className = "snip-tag";
    tag.textContent = t.action;
    name.appendChild(tag);

    const del = document.createElement("button");
    del.className = "snip-del";
    del.textContent = "×";
    del.addEventListener("click", () => {
      triggers = triggers.filter((x) => x !== t);
      render();
      void persist();
    });

    row.appendChild(name);
    row.appendChild(del);
    list.appendChild(row);
  }
}

function add() {
  const patEl = $("trigPattern") as HTMLInputElement;
  const pattern = patEl.value.trim();
  const action = ($("trigAction") as HTMLSelectElement).value as Trigger["action"];
  if (!pattern) {
    status("enter a pattern");
    return;
  }
  try {
    new RegExp(pattern);
  } catch (e) {
    status(`bad regex: ${e}`);
    return;
  }
  triggers.push({ pattern, action });
  patEl.value = "";
  render();
  void persist();
  status(`added /${pattern}/`);
}

export function openTriggers() {
  $("trigModal").classList.remove("hidden");
  render();
}

function close() {
  $("trigModal").classList.add("hidden");
}

export function initTriggers(deps: { notify: (msg: string) => void; stopBroadcast: () => boolean }) {
  notify = deps.notify;
  stopBroadcast = deps.stopBroadcast;
  $("trigClose").addEventListener("click", close);
  $("trigSave").addEventListener("click", add);
  void load();
}
