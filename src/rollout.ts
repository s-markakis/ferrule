import { findError } from "./capture";
import { compare, takeHealth } from "./checks";
import { apply, arm, keep, undo, undoable, type Armed, type Dev } from "./protect";
import { family } from "./tables";

// The same change on many devices: one device first, then in batches. Each one
// is protected, checked, and undone if something broke; one failure stops the
// rest. Devices already changed and checked keep the change.

export interface Options {
  minutes: number;
  batch: number;
  settleMs: number; // wait before checking, for routing to converge
  afterFirst: () => Promise<boolean>;
  stopped: () => boolean;
}

export type Step = "working" | "kept" | "undone" | "undo pending" | "NOT undone" | "refused";

// Each line can be more than one action, and RouterOS can undo at most 100.
const MAX_ROS_LINES = 90;

export function changeLines(text: string): string[] {
  return text.split(/\r?\n/).map((l) => l.trimEnd()).filter((l) => l.trim() && !/^\s*[#!]/.test(l));
}

async function one(d: Dev, lines: string[], o: Options, on: (s: Step, detail: string) => void): Promise<boolean> {
  let armed: Armed | null = null;
  try {
    on("working", "checking before");
    const before = await takeHealth(d);
    on("working", "turning on undo protection");
    armed = await arm(d, o.minutes);
    const deadline = Date.now() + o.minutes * 60000;
    for (const [i, line] of lines.entries()) {
      if (o.stopped()) throw new Error("stopped");
      if (Date.now() > deadline) throw new Error(`took longer than ${o.minutes} minutes`);
      on("working", `line ${i + 1} of ${lines.length}`);
      const out = await d.capture(line, 30000);
      if (out === null) throw new Error(`no prompt back after "${line.trim()}"`);
      const err = findError(d.device, out);
      if (err) throw new Error(err);
    }
    if (!armed.live) await apply(d, armed);
    on("working", "waiting before the check");
    await new Promise((r) => setTimeout(r, o.settleMs));
    on("working", "checking after");
    const broke = compare(before, await takeHealth(d)).filter((f) => f.bad);
    if (broke.length) throw new Error(broke.map((f) => f.text).join("; "));
    if (Date.now() > deadline) throw new Error(`took longer than ${o.minutes} minutes`);
    if (!(await undoable(d, armed))) on("working", "RouterOS lost its undo history; the checks passed");
    on("kept", await keep(d, armed));
    return true;
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e);
    if (!armed) {
      on("refused", why);
      return false;
    }
    try {
      const u = await undo(d, armed);
      on(u.done ? "undone" : "undo pending", u.done ? why : `${why}; ${u.text}`);
    } catch (e2) {
      on("NOT undone", `${why}. Undo failed: ${e2 instanceof Error ? e2.message : e2}`);
    }
    return false;
  }
}

export async function rollout(devs: Dev[], lines: string[], o: Options, on: (i: number, s: Step, detail: string) => void): Promise<string> {
  if (!devs.length) throw new Error("no devices chosen");
  if (!lines.length) throw new Error("no commands to send");
  const kind = family(devs[0].device);
  if (!kind || devs.some((d) => family(d.device) !== kind)) throw new Error("choose devices of the same kind: MikroTik, Cisco IOS or Junos");
  if (kind === "mikrotik" && lines.length > MAX_ROS_LINES) throw new Error(`at most ${MAX_ROS_LINES} lines: RouterOS can undo only its last 100 actions`);

  const last = new Map<number, Step>();
  const go = (i: number) =>
    one(devs[i], lines, o, (s, detail) => {
      last.set(i, s);
      on(i, s, detail);
    });
  let next = 1;
  let ok = await go(0);
  if (ok && devs.length > 1) ok = await o.afterFirst();
  while (ok && next < devs.length && !o.stopped()) {
    const batch = devs.slice(next, next + o.batch).map((_, k) => next + k);
    next += batch.length;
    ok = (await Promise.all(batch.map(go))).every(Boolean);
  }
  const n = (s: Step) => [...last.values()].filter((x) => x === s).length;
  const parts = (["kept", "undone", "undo pending", "refused"] as Step[]).filter(n).map((s) => `${n(s)} ${s}`);
  const stuck = [...last].filter(([, s]) => s === "NOT undone").map(([i]) => devs[i].title);
  if (stuck.length) parts.unshift(`${stuck.join(", ")}: NOT undone, look at it now`);
  if (devs.length > last.size) parts.push(`${devs.length - last.size} not touched`);
  return parts.join(", ");
}
