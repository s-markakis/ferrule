import { cleanCapture, findError } from "./capture";
import type { Asker } from "./checks";
import { family } from "./tables";

// A change that undoes itself unless it is kept, using what each system offers:
//   RouterOS  Safe Mode              undone when the session ends
//   IOS       configure … revert     undone by a timer on the device
//   Junos     commit confirmed       undone by a timer on the device
// RouterOS has no timer, so there the countdown is ferrule's (change.ts); if
// ferrule or the link dies, the session ends and RouterOS undoes it by itself.

export interface Dev extends Asker {
  exchange(data: string, until: RegExp, timeoutMs: number): Promise<string | null>;
  send(data: string): void;
  drop(): Promise<void>; // end the connection from this side
}

export interface Armed {
  kind: "mikrotik" | "cisco" | "junos";
  minutes: number;
  mark: string; // RouterOS: newest history entry when Safe Mode began
  live: boolean; // Junos: false until the candidate config is applied
}

export interface Undone {
  done: boolean; // false: the device will do it, but hasn't yet
  text: string;
}

const PROMPT = /\] (?:\/\S*)?(?:<SAFE> |> )$/;
const SAFE = /<SAFE> $/;
const HISTORY = "/system history find";

async function run(d: Dev, cmd: string, ms = 20000): Promise<string> {
  const out = await d.capture(cmd, ms);
  if (out === null) throw new Error(`${d.title} didn't answer "${cmd}"`);
  const err = findError(d.device, out);
  if (err) throw new Error(err);
  return cleanCapture(out, cmd).trim();
}

export async function arm(d: Dev, minutes: number): Promise<Armed> {
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > 60) throw new Error("minutes: a whole number from 1 to 60");
  const kind = family(d.device);
  const a: Armed = { kind: kind!, minutes, mark: "", live: true };
  switch (kind) {
    case "mikrotik": {
      // Ctrl-X toggles: pressed twice it would make another change permanent.
      const now = await d.exchange("\x03", PROMPT, 5000);
      if (now === null) throw new Error(`${d.title} isn't at a prompt`);
      if (SAFE.test(now)) throw new Error(`${d.title} is already in Safe Mode; leave it first (Ctrl-X keeps, /quit undoes)`);
      const out = await d.exchange("\x18", /<SAFE> $|\[u\/r[^\]]*\]\?? ?$/, 8000);
      if (out && !SAFE.test(out)) {
        d.send("d"); // abort: neither undo nor release what the other session did
        throw new Error("another session on this device is using Safe Mode");
      }
      if (!out) throw new Error("the device didn't enter Safe Mode");
      a.mark = /^\*[0-9A-F]+$/m.exec(await run(d, `:put [:pick [${HISTORY} where !redoable] 0]`))?.[0] ?? "";
      return a;
    }
    case "cisco": {
      if (d.device === "cisco-config") throw new Error("leave config mode first (end)");
      const cmd = `configure terminal revert timer ${minutes}`;
      const out = (await d.capture(cmd, 60000)) ?? "";
      const err = findError(d.device, out);
      if (!err && /Rollback Confirmed Change/i.test(out)) return a;
      // Config mode without the timer would be a change with no way back.
      if ((d.device as string) === "cisco-config") await d.capture("end");
      throw new Error(err ?? 'the device didn\'t start its revert timer. It needs a config archive: "archive", then "path flash:cfg"');
    }
    case "junos":
      if (d.device === "junos-config") throw new Error("leave config mode first (exit)");
      await run(d, "configure exclusive");
      if ((d.device as string) !== "junos-config") throw new Error("the device didn't enter config mode");
      a.live = false;
      return a;
    default:
      throw new Error("works only on MikroTik, Cisco IOS and Junos");
  }
}

// Junos: make the candidate config live, on trial.
export async function apply(d: Dev, a: Armed): Promise<void> {
  const out = await run(d, `commit confirmed ${a.minutes}`, 120000);
  if (!/commit complete/i.test(out)) throw new Error("the device didn't confirm the commit");
  a.live = true;
}

// Can the device still undo it? RouterOS remembers 100 actions. After that Safe
// Mode undoes nothing at all, and the prompt goes on saying <SAFE>.
export async function undoable(d: Dev, a: Armed): Promise<boolean> {
  if (a.kind !== "mikrotik") return true;
  if (a.mark) return (await run(d, `:put [:len [${HISTORY} where .id=${a.mark}]]`)) === "1";
  return Number(await run(d, `:put [:len [${HISTORY}]]`)) < 100;
}

async function inSafeMode(d: Dev): Promise<boolean | null> {
  const out = await d.exchange("\x03", PROMPT, 5000);
  return out === null ? null : SAFE.test(out);
}

export async function keep(d: Dev, a: Armed): Promise<string> {
  switch (a.kind) {
    case "mikrotik": {
      if (!(await inSafeMode(d))) throw new Error(`${d.title} is not in Safe Mode any more; check what is on it`);
      const out = await d.exchange("\x18", /\] (?:\/\S*)?> $/, 8000);
      if (!out || !/Releas/i.test(out)) throw new Error("the device didn't leave Safe Mode");
      return "kept";
    }
    case "cisco": {
      if (d.device === "cisco-config") await run(d, "end");
      const out = await run(d, "configure confirm");
      if (/no rollback/i.test(out)) throw new Error(out);
      return 'kept, but not saved: "write memory" makes it survive a restart';
    }
    case "junos": {
      if (!a.live) throw new Error("not applied yet");
      const out = await run(d, "commit", 120000);
      if (!/commit complete/i.test(out)) throw new Error("the device didn't confirm the commit");
      await run(d, "exit");
      return "kept";
    }
  }
}

export async function undo(d: Dev, a: Armed): Promise<Undone> {
  switch (a.kind) {
    case "mikrotik": {
      const safe = await inSafeMode(d);
      if (safe === null) {
        await d.drop();
        return { done: false, text: "no answer, so the connection was closed. RouterOS undoes the change when it notices, usually within a few minutes" };
      }
      if (!safe) throw new Error(`${d.title} is not in Safe Mode any more; check what is on it`);
      if (!(await undoable(d, a))) {
        throw new Error("over 100 changes were made, and RouterOS can no longer undo them. The changes are live; use the config saved before the change to go back");
      }
      if (await d.exchange("/quit\r", /\[y\/N\]: ?$/, 5000)) d.send("y");
      else await d.drop();
      return { done: true, text: "undone; Safe Mode ends the session" };
    }
    case "cisco": {
      if (d.device === "cisco-config") await run(d, "end");
      const out = await run(d, "configure revert now", 120000);
      if (/no rollback/i.test(out)) throw new Error(out);
      return { done: true, text: "undone" };
    }
    case "junos":
      await run(d, a.live ? "rollback 1" : "rollback 0");
      if (a.live && !/commit complete/i.test(await run(d, "commit", 120000))) throw new Error("the device didn't confirm the rollback");
      await run(d, "exit");
      return { done: true, text: "undone" };
  }
}
