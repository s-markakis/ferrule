import { invoke } from "@tauri-apps/api/core";
import type { Session } from "./session";
import { askText } from "./ask";
import { captureAfter, captureConfig } from "./changewin";
import { compare, takeHealth, type Finding, type Health } from "./checks";
import { apply, arm, keep, undo, undoable, type Armed, type Dev } from "./protect";
import { family } from "./tables";

// Protected change: note the device's state, turn on its undo, let the operator
// work in the terminal, then compare and keep or undo. One per tab.

interface Change {
  s: Session;
  dev: Dev;
  armed: Armed | null; // null once it is over
  before: Health;
  ends: number;
  busy: string; // what is running now
  note: string;
}

interface Deps {
  active: () => Session | null;
  exists: (id: string) => boolean;
  reconnect: (id: string) => void;
  status: (m: string) => void;
}

const changes = new Map<string, Change>();
let deps: Deps;
let shownFor = ""; // the tab the open report is about
const $ = (id: string) => document.getElementById(id)!;
const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function asDev(s: Session): Dev {
  return {
    get device() { return s.device; },
    get title() { return s.title; },
    get cols() { return s.cols; },
    capture: (c, ms) => s.capture(c, ms),
    exchange: (d, re, ms) => s.exchange(d, re, ms),
    send: (d) => s.send(d),
    drop: () => invoke("session_close", { id: s.id }),
  };
}

export const isProtected = (id: string) => !!changes.get(id)?.armed;

const clock = (ms: number) => {
  const s = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};

export function renderChange() {
  const c = changes.get(deps.active()?.id ?? "");
  $("chgBar").classList.toggle("hidden", !c);
  if (!c) return;
  const live = !!c.armed?.live;
  $("chgText").textContent = c.busy
    ? `${c.busy}…`
    : c.note || (live ? `Protected change: undone in ${clock(c.ends - Date.now())} unless you keep it` : "Protected change: nothing is live until you apply it");
  $("chgBar").classList.toggle("soon", live && c.ends - Date.now() < 60000);
  const show = (id: string, on: boolean) => {
    $(id).classList.toggle("hidden", !on);
    ($(id) as HTMLButtonElement).disabled = !!c.busy;
  };
  show("chgApply", !!c.armed && !live);
  show("chgCheck", live || !c.armed);
  show("chgKeep", live);
  show("chgUndo", !!c.armed);
  show("chgDone", !c.armed);
}

// One thing at a time per device: two commands at once would mix their output.
async function step(c: Change, what: string, fn: () => Promise<void>) {
  if (c.busy) return;
  c.busy = what;
  renderChange();
  try {
    await fn();
  } catch (e) {
    c.note = "";
    deps.status(`${c.s.title}: ${msg(e)}`);
    report(c, [{ bad: true, text: msg(e) }], `${what}: it didn't work`);
  } finally {
    c.busy = "";
    renderChange();
  }
}

export async function startChange() {
  const s = deps.active();
  if (!s || s.closed || !family(s.device)) return deps.status("protected change: open a MikroTik, Cisco IOS or Junos session first");
  if (isProtected(s.id)) return deps.status(`${s.title} already has a protected change`);
  const answer = await askText(
    "Protected change",
    `${s.title}: how many minutes do you need? The change is undone after that, or if you lose the connection, unless you keep it.`,
    "5"
  );
  if (answer === null) return;
  const c: Change = { s, dev: asDev(s), armed: null, before: {} as Health, ends: 0, busy: "", note: "" };
  changes.set(s.id, c);
  let started = false;
  await step(c, "Starting the protected change", async () => {
    c.before = await takeHealth(c.dev, (t) => deps.status(`${s.title}: reading ${t}`));
    const saved = await captureConfig("before", s);
    c.armed = await arm(c.dev, Number(answer));
    c.ends = Date.now() + c.armed.minutes * 60000;
    started = true;
    deps.status(`${s.title}: protected${saved ? "; the config before the change is saved" : ", but the config could not be saved"}. Make your change`);
  });
  if (!started) changes.delete(s.id);
  renderChange();
}

async function findings(c: Change): Promise<Finding[]> {
  const f = compare(c.before, await takeHealth(c.dev, (t) => deps.status(`${c.s.title}: checking ${t}`)));
  if (c.armed?.live && !(await undoable(c.dev, c.armed))) {
    f.unshift({ bad: true, text: "RouterOS can no longer undo this: over 100 changes were made. They are live already" });
  }
  return f;
}

function report(c: Change, f: Finding[], title: string) {
  shownFor = c.s.id;
  $("chgTitle").textContent = `${c.s.title}: ${title}`;
  $("chgList").replaceChildren(
    ...(f.length ? f : [{ bad: false, text: "Nothing was lost: interfaces, addresses, routes, neighbours and ARP are as before." }]).map((x) => {
      const d = document.createElement("div");
      d.className = x.bad ? "chg-bad" : "chg-info";
      d.textContent = x.text;
      return d;
    })
  );
  const live = !!c.armed?.live;
  $("chgKeepAnyway").classList.toggle("hidden", !live);
  const bad = f.some((x) => x.bad);
  $("chgKeepAnyway").textContent = bad ? "Keep anyway" : "Keep";
  $("chgKeepAnyway").classList.toggle("primary", !bad);
  $("chgUndoNow").classList.toggle("primary", bad);
  $("chgUndoNow").classList.toggle("hidden", !live);
  $("chgModal").classList.remove("hidden");
}
const closeReport = () => $("chgModal").classList.add("hidden");

const verdict = (f: Finding[]) => {
  const n = f.filter((x) => x.bad).length;
  return n ? `${n} problem${n === 1 ? "" : "s"}` : f.length ? "changed, nothing lost" : "no difference";
};

async function check(c: Change) {
  await step(c, "Checking", async () => {
    const f = await findings(c);
    report(c, f, verdict(f));
  });
}

async function confirm(c: Change) {
  const text = await keep(c.dev, c.armed!);
  c.armed = null;
  c.note = `Change ${text}.`;
  deps.status(`${c.s.title}: ${text}`);
}

async function keepChange(c: Change, anyway: boolean) {
  await step(c, anyway ? "Keeping the change" : "Checking before keeping", async () => {
    if (!anyway) {
      const f = await findings(c);
      if (f.some((x) => x.bad)) return report(c, f, verdict(f));
    }
    // The check may have outlasted the timer; then it is no longer ours to keep.
    if (Date.now() >= c.ends) throw new Error("time ran out before it was kept");
    await confirm(c);
  });
}

async function undoChange(c: Change) {
  await step(c, "Undoing the change", async () => {
    const wasRos = c.armed!.kind === "mikrotik";
    const u = await undo(c.dev, c.armed!);
    c.armed = null;
    c.note = u.done ? "Change undone. Check compares the device with how it was." : `Not undone yet: ${u.text}.`;
    deps.status(`${c.s.title}: ${u.text}`);
    // Undoing in RouterOS ends the session, so open it again.
    if (wasRos && (c.s.spec.kind === "ssh" || c.s.spec.kind === "tcp")) setTimeout(() => deps.exists(c.s.id) && deps.reconnect(c.s.id), u.done ? 1500 : 5000);
  });
}

function tick() {
  for (const [id, c] of changes) {
    if (!deps.exists(id)) {
      changes.delete(id);
      continue;
    }
    if (!c.armed?.live || c.busy || Date.now() < c.ends) continue;
    if (c.armed.kind === "mikrotik") {
      deps.status(`${c.s.title}: time is up, undoing the change`);
      closeReport();
      void undoChange(c).then(() => {
        // It failed: say so once and stop, don't try again every second.
        if (c.armed) c.ends = Infinity;
      });
    } else {
      c.armed = null;
      c.note = "Time ran out: the device undoes the change by itself. Check compares it with how it was.";
      closeReport();
      deps.status(`${c.s.title}: ${c.note}`);
    }
  }
  renderChange();
}

// The session ended. Safe Mode goes with it; the timers of the others run on.
export function changeSessionClosed(id: string) {
  const c = changes.get(id);
  if (c?.armed?.kind === "mikrotik" && !c.busy) {
    c.armed = null;
    c.note = "The connection ended, so RouterOS undoes the change. Reconnect, then Check.";
  }
  renderChange();
}

export function initChange(d: Deps) {
  deps = d;
  const on = (id: string, fn: (c: Change) => void) =>
    $(id).addEventListener("click", () => {
      const c = changes.get(deps.active()?.id ?? "");
      if (c) fn(c);
    });
  on("chgApply", (c) =>
    void step(c, "Applying", async () => {
      await apply(c.dev, c.armed!);
      c.ends = Date.now() + c.armed!.minutes * 60000;
    })
  );
  on("chgCheck", (c) => void check(c));
  on("chgKeep", (c) => void keepChange(c, false));
  on("chgUndo", (c) => void undoChange(c));
  on("chgDone", (c) => {
    changes.delete(c.s.id);
    renderChange();
  });
  // The report's own buttons act on the device it is about, not on whatever tab
  // is in front by now.
  const inReport = (id: string, fn: (c: Change) => void) =>
    $(id).addEventListener("click", () => {
      closeReport();
      const c = changes.get(shownFor);
      if (c) fn(c);
    });
  inReport("chgKeepAnyway", (c) => c.armed && void keepChange(c, true));
  inReport("chgUndoNow", (c) => c.armed && void undoChange(c));
  $("chgConfig").addEventListener("click", () => {
    closeReport();
    captureAfter();
  });
  $("chgClose").addEventListener("click", closeReport);
  setInterval(tick, 1000);
}
