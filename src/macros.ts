import { invoke } from "@tauri-apps/api/core";
import type { Session } from "./session";
import type { Device } from "./detect";

// A scripted login/config sequence: send a line, optionally wait for the device
// to echo an expected pattern before the next step. The "better than SecureCRT"
// automation the AI copilot doesn't cover — deterministic, offline, replayable.
export interface Step {
  send: string;
  expect?: string; // regex; if set, gate the next step on it (else a short delay)
}

export interface Macro {
  name: string;
  device?: string;
  steps: Step[];
}

// Compact editor DSL: one step per line, `command  @@ expect-regex` (the `@@`
// and expect are optional). Blank lines are skipped. Kept pure for testing.
export function parseMacroBody(body: string): Step[] {
  const steps: Step[] = [];
  for (const raw of body.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    const at = line.indexOf("@@");
    if (at >= 0) {
      const send = line.slice(0, at).trim();
      const expect = line.slice(at + 2).trim();
      steps.push(expect ? { send, expect } : { send });
    } else {
      steps.push({ send: line });
    }
  }
  return steps;
}

function stepsToBody(steps: Step[]): string {
  return steps.map((s) => (s.expect ? `${s.send}  @@ ${s.expect}` : s.send)).join("\n");
}

const STEP_TIMEOUT_MS = 15000;
const STEP_GAP_MS = 350; // pacing when a step has no expect

let macros: Macro[] = [];
let getActive: () => Session | null = () => null;
let sendRaw: (text: string) => void = () => {};
let deviceFn: () => Device = () => "unknown";

const $ = (id: string) => document.getElementById(id)!;
const status = (m: string) => ($("macroStatus").textContent = m);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function bucket(d: Device): string {
  if (d === "cisco" || d === "cisco-config") return "cisco";
  if (d === "mikrotik") return "mikrotik";
  if (d === "linux") return "linux";
  return "";
}

async function load() {
  try {
    const raw = await invoke<string>("blob_load", { key: "macros" });
    macros = raw ? JSON.parse(raw) : [];
  } catch (e) {
    status(`load failed: ${e}`);
    macros = [];
  }
  render();
}

async function persist() {
  try {
    await invoke("blob_save", { key: "macros", data: JSON.stringify(macros) });
  } catch (e) {
    status(`save failed: ${e}`);
  }
}

// Run a macro against the active tab: send each step, gate on its expect (or a
// short pace), abort on a timeout so a wrong prompt doesn't run the whole block.
async function run(m: Macro) {
  const s = getActive();
  if (!s) {
    status("no active session");
    return;
  }
  status(`running ${m.name}…`);
  for (let i = 0; i < m.steps.length; i++) {
    const step = m.steps[i];
    sendRaw(step.send + "\r");
    if (step.expect) {
      let re: RegExp;
      try {
        re = new RegExp(step.expect);
      } catch {
        status(`step ${i + 1}: bad expect /${step.expect}/`);
        return;
      }
      const ok = await s.waitFor(re, STEP_TIMEOUT_MS);
      if (!ok) {
        status(`step ${i + 1}: timed out waiting for /${step.expect}/ — stopped`);
        return;
      }
    } else {
      await sleep(STEP_GAP_MS);
    }
  }
  status(`${m.name} done (${m.steps.length} steps)`);
}

function render() {
  const list = $("macroList");
  list.innerHTML = "";
  const filter = ($("macroFilter") as HTMLInputElement).checked;
  const dev = bucket(deviceFn());
  const shown = macros.filter((m) => !filter || !m.device || m.device === dev);

  if (shown.length === 0) {
    const e = document.createElement("div");
    e.className = "tree-empty";
    e.textContent = macros.length ? "no macros for this device" : "no macros yet";
    list.appendChild(e);
    return;
  }

  for (const m of shown) {
    const row = document.createElement("div");
    row.className = "snip-row";

    const name = document.createElement("span");
    name.className = "snip-name";
    name.textContent = m.name;
    const count = document.createElement("span");
    count.className = "snip-tag";
    count.textContent = `${m.steps.length} steps${m.device ? " · " + m.device : ""}`;
    name.appendChild(count);
    name.title = "click to edit";
    name.addEventListener("click", () => edit(m));

    const runBtn = document.createElement("button");
    runBtn.className = "snip-send";
    runBtn.textContent = "▶";
    runBtn.title = "run against the active tab";
    runBtn.addEventListener("click", () => void run(m));

    const del = document.createElement("button");
    del.className = "snip-del";
    del.textContent = "×";
    del.addEventListener("click", () => {
      macros = macros.filter((x) => x !== m);
      render();
      void persist();
    });

    row.appendChild(name);
    row.appendChild(runBtn);
    row.appendChild(del);
    list.appendChild(row);
  }
}

// Load a macro back into the add form for editing (delete-and-re-add on save).
function edit(m: Macro) {
  ($("macroName") as HTMLInputElement).value = m.name;
  ($("macroDevice") as HTMLSelectElement).value = m.device ?? "";
  ($("macroBody") as HTMLTextAreaElement).value = stepsToBody(m.steps);
  macros = macros.filter((x) => x !== m);
  render();
}

function add() {
  const nameEl = $("macroName") as HTMLInputElement;
  const bodyEl = $("macroBody") as HTMLTextAreaElement;
  const device = ($("macroDevice") as HTMLSelectElement).value || undefined;
  const name = nameEl.value.trim();
  const steps = parseMacroBody(bodyEl.value);
  if (!name || steps.length === 0) {
    status("name and at least one step required");
    return;
  }
  macros.push({ name, device, steps });
  nameEl.value = "";
  bodyEl.value = "";
  render();
  void persist();
  status(`saved ${name}`);
}

export function openMacros() {
  $("macroModal").classList.remove("hidden");
  render();
}

function close() {
  $("macroModal").classList.add("hidden");
}

export function initMacros(deps: {
  getActive: () => Session | null;
  sendRaw: (text: string) => void;
  getDevice: () => Device;
}) {
  getActive = deps.getActive;
  sendRaw = deps.sendRaw;
  deviceFn = deps.getDevice;
  $("macroClose").addEventListener("click", close);
  $("macroSave").addEventListener("click", add);
  ($("macroFilter") as HTMLInputElement).addEventListener("change", render);
  void load();
}
