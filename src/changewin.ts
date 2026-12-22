import { invoke } from "@tauri-apps/api/core";
import type { Session } from "./session";
import { captureCommands, cleanCapture } from "./capture";
import { showDiff } from "./configs";

// Change window: capture the running config BEFORE a change and again AFTER,
// and show what actually changed. One action each — the capture runs the right
// command for the device, waits for the prompt, and saves a tagged snapshot.

interface EvidenceFile {
  name: string;
  mtime: number;
}

let getActive: () => Session | null = () => null;
let status: (msg: string) => void = () => {};

// The file-name stem snapshot_save uses for a host (mirrors `sanitize` in main.rs).
export function hostStem(host: string): string {
  return host.replace(/[^A-Za-z0-9._-]/g, "_") || "session";
}

// The newest "before" snapshot for a host among the configs evidence files.
export function latestBefore(files: EvidenceFile[], host: string): string | null {
  const stem = hostStem(host) + "-";
  const hits = files
    .filter((f) => f.name.startsWith(stem) && /-before\.txt(\.qsafe)?$/.test(f.name))
    .sort((a, b) => b.mtime - a.mtime || (a.name < b.name ? 1 : -1));
  return hits[0]?.name ?? null;
}

function hostOf(s: Session): string {
  return s.spec.kind === "ssh" || s.spec.kind === "tcp" ? s.spec.host : s.title;
}

// Save one config; false if it could not be read.
export async function captureConfig(tag: "before" | "after", s = getActive()): Promise<boolean> {
  if (!s || s.closed) {
    status("change window: no live session");
    return false;
  }
  const plan = captureCommands(s.device);
  if ("error" in plan) {
    status(`change window: ${plan.error}`);
    return false;
  }
  status(`capturing ${tag} config…`);
  if (plan.pre && (await s.capture(plan.pre, 10000)) === null) {
    status(`change window: no prompt back after "${plan.pre}"`);
    return false;
  }
  const raw = await s.capture(plan.cmd, 90000);
  if (raw === null) {
    status("change window: capture timed out (no prompt came back)");
    return false;
  }
  const text = cleanCapture(raw, plan.cmd);
  if (!text.trim()) {
    status("change window: the device returned an empty config — not saved");
    return false;
  }
  const host = hostOf(s);
  try {
    const name = await invoke<string>("snapshot_save", { host, text, tag });
    if (tag === "before") {
      status(`BEFORE captured for ${host} (${text.split("\n").length} lines) — make the change, then capture AFTER`);
      return true;
    }
    const files = await invoke<EvidenceFile[]>("evidence_list", { kind: "configs" });
    const before = latestBefore(files, host);
    if (!before) {
      status(`AFTER captured for ${host}, but there is no BEFORE snapshot to compare with`);
      return true;
    }
    status(`AFTER captured for ${host} — diff against ${before}`);
    showDiff(before, name);
    return true;
  } catch (e) {
    status(`change window: ${e}`);
    return false;
  }
}

export const captureBefore = () => void captureConfig("before");
export const captureAfter = () => void captureConfig("after");

export function initChangeWindow(deps: { getActive: () => Session | null; status: (msg: string) => void }) {
  getActive = deps.getActive;
  status = deps.status;
}
