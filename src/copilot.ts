import { invoke } from "@tauri-apps/api/core";
import type { Device } from "./detect";

interface Hooks {
  context: () => string; // terminal context to reason over
  device: () => Device; // active device type
  send: (text: string) => void; // send generated commands to the active tab
}

let hooks: Hooks;
const $ = (id: string) => document.getElementById(id)!;

function status(msg: string) {
  $("aiStatus").textContent = msg;
}

// Prefer the fenced code block if the answer has one (so "→ terminal" sends
// commands, not prose).
function commandsFrom(answer: string): string {
  const m = answer.match(/```[a-zA-Z]*\n([\s\S]*?)```/);
  return (m ? m[1] : answer).trim();
}

async function ask() {
  const mode = ($("aiMode") as HTMLSelectElement).value;
  const context = ($("aiContext") as HTMLTextAreaElement).value;
  const question = ($("aiQuestion") as HTMLInputElement).value;
  const device = hooks.device();
  if (mode === "config" && !question.trim()) {
    status("describe what config to generate");
    return;
  }
  status("thinking… (local model)");
  $("aiAnswer").textContent = "";
  try {
    const answer = await invoke<string>("copilot_ask", { mode, device, context, question });
    $("aiAnswer").textContent = answer;
    status("done");
  } catch (e) {
    status(`${e}`);
  }
}

function sendAnswer() {
  const answer = $("aiAnswer").textContent || "";
  if (!answer.trim()) {
    status("nothing to send");
    return;
  }
  const cmds = commandsFrom(answer);
  hooks.send(cmds.endsWith("\n") ? cmds : cmds + "\n");
  status("sent to the active tab (through the paste-guard)");
}

export function openCopilot() {
  ($("aiContext") as HTMLTextAreaElement).value = hooks.context();
  $("aiDevice").textContent = hooks.device();
  $("aiModal").classList.remove("hidden");
  ($("aiQuestion") as HTMLInputElement).focus();
}

function close() {
  $("aiModal").classList.add("hidden");
}

export function initCopilot(h: Hooks) {
  hooks = h;
  $("aiClose").addEventListener("click", close);
  $("aiAsk").addEventListener("click", () => void ask());
  $("aiSend").addEventListener("click", sendAnswer);
  ($("aiQuestion") as HTMLInputElement).addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      void ask();
    }
  });
}
