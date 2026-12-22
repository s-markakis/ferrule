import type { Session } from "./session";
import { asDev, isProtected } from "./change";
import { changeLines, rollout, type Step } from "./rollout";
import { deviceLabel } from "./detect";
import { family } from "./tables";

interface Deps {
  sessions: () => Session[];
  chosen: () => Set<string>; // tabs in the broadcast group
  active: () => Session | null;
  reconnect: (id: string) => void;
  status: (m: string) => void;
}

let deps: Deps;
let running = false;
let stop = false;
let answer: ((go: boolean) => void) | null = null;
const $ = (id: string) => document.getElementById(id)!;
const val = (id: string) => ($(id) as HTMLInputElement).value;
const say = (m: string) => ($("rollStatus").textContent = m);

function buttons() {
  ($("rollStart") as HTMLButtonElement).disabled = running;
  $("rollStart").classList.toggle("hidden", !!answer);
  $("rollGo").classList.toggle("hidden", !answer);
  $("rollStop").classList.toggle("hidden", !running);
}

function list() {
  const active = deps.active();
  const group = deps.chosen();
  const rows = deps.sessions().filter((s) => !s.closed && family(s.device));
  $("rollList").replaceChildren(
    ...rows.map((s) => {
      const row = document.createElement("label");
      row.className = "roll-row";
      row.dataset.id = s.id;
      const box = document.createElement("input");
      box.type = "checkbox";
      box.checked = group.size ? group.has(s.id) : s === active;
      const name = document.createElement("b");
      name.textContent = s.title;
      const what = document.createElement("span");
      what.className = "muted";
      what.textContent = `${deviceLabel(s.device)}${s.env === "prod" ? " · Production" : ""}`;
      row.append(box, name, what);
      return row;
    })
  );
  if (!rows.length) say("Open a tab to each device first (MikroTik, Cisco IOS or Junos).");
}

const rowOf = (id: string) => document.querySelector<HTMLElement>(`#rollList [data-id="${CSS.escape(id)}"]`);

async function start() {
  const ids = [...document.querySelectorAll<HTMLElement>("#rollList .roll-row")].filter((r) => r.querySelector("input")!.checked).map((r) => r.dataset.id!);
  const targets = deps.sessions().filter((s) => ids.includes(s.id));
  const whole = (id: string, min: number, max: number) => {
    const n = Number(val(id));
    return Number.isInteger(n) && n >= min && n <= max ? n : null;
  };
  const [minutes, batch, settle] = [whole("rollMinutes", 1, 60), whole("rollBatch", 1, 20), whole("rollSettle", 0, 600)];
  if (minutes === null || batch === null || settle === null) return say("Check the numbers: undo after 1–60 minutes, 1–20 devices at a time, wait 0–600 seconds.");
  if (settle >= minutes * 60) return say("The wait before the check is longer than the undo time.");
  const taken = targets.find((s) => isProtected(s.id));
  if (taken) return say(`${taken.title} has a protected change open; finish that first.`);

  running = true;
  stop = false;
  buttons();
  for (const t of targets) {
    const row = rowOf(t.id);
    if (!row) continue;
    delete row.dataset.step;
    row.querySelector("span")!.textContent = "waiting";
  }
  say("");
  try {
    const summary = await rollout(
      targets.map(asDev),
      changeLines(val("rollLines")),
      {
        minutes,
        batch,
        settleMs: settle * 1000,
        stopped: () => stop,
        afterFirst: () =>
          new Promise<boolean>((resolve) => {
            answer = resolve;
            say(`${targets[0].title} took the change and passed its checks. Continue with the other ${targets.length - 1}?`);
            deps.status("Staged rollout: the first device is done, waiting for you to continue");
            buttons();
          }),
      },
      (i, s: Step, detail) => {
        const t = targets[i];
        const row = rowOf(t.id);
        if (row) {
          row.dataset.step = s;
          row.querySelector("span")!.textContent = s === "working" ? detail : `${s}${detail && detail !== s ? `: ${detail}` : ""}`;
        }
        // Undoing in RouterOS ends the session.
        if ((s === "undone" || s === "undo pending") && family(t.device) === "mikrotik") setTimeout(() => t.closed && deps.reconnect(t.id), 2500);
      }
    );
    say(`Done: ${summary}.`);
    deps.status(`Staged rollout: ${summary}`);
  } catch (e) {
    say(e instanceof Error ? e.message : String(e));
  } finally {
    running = false;
    answer = null;
    buttons();
  }
}

export function openRollout() {
  $("rollModal").classList.remove("hidden");
  if (!running) {
    say("");
    list();
  }
  buttons();
}

export function initRollout(d: Deps) {
  deps = d;
  const reply = (go: boolean) => {
    const a = answer;
    answer = null;
    say("");
    a?.(go);
    buttons();
  };
  $("rollStart").addEventListener("click", () => void start());
  $("rollGo").addEventListener("click", () => reply(true));
  $("rollStop").addEventListener("click", () => {
    stop = true;
    say("Stopping: a device in the middle of its change is undone first.");
    if (answer) reply(false);
  });
  // Closing the window doesn't stop a rollout; the status bar reports the end.
  $("rollClose").addEventListener("click", () => $("rollModal").classList.add("hidden"));
}
