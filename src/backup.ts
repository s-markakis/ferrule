import { invoke } from "@tauri-apps/api/core";
import { isVolatile } from "./capture";
import { askSecret, askText } from "./ask";

// Backups and drift, through router-backup-orchestrator (see backup.rs). A
// device has drifted when its latest config differs from the one the operator
// last marked as reviewed.

export interface Attempt {
  id: string;
  at: string;
  ok: boolean;
  sha: string;
  stored: boolean;
  error: string;
}
interface Device {
  name: string;
  host: string;
  kind: string;
  site: string;
  schedule: string;
  attempts: Attempt[];
}
interface Fleet {
  devices: Device[];
  command: string | null;
  locked: boolean;
  scheduler: boolean | null;
}
interface Review {
  state: "never" | "ok" | "changed" | "failed";
  latest: Attempt | null;
  change: { from: string; to: string } | null;
  error: string;
}

export function review(attempts: Attempt[], seen: string | undefined): Review {
  const good = attempts.filter((a) => a.ok);
  const latest = good[good.length - 1] ?? null;
  const last = attempts[attempts.length - 1];
  const error = last && !last.ok ? last.error || "backup failed" : "";
  if (!latest) return { state: error ? "failed" : "never", latest, change: null, error };

  const drifted = seen !== undefined && seen !== latest.sha;
  const usable = good.filter((a) => a.stored && a.sha !== latest.sha).reverse();
  const from = (drifted && usable.find((a) => a.sha === seen)) || usable[0];
  return {
    state: error ? "failed" : drifted ? "changed" : "ok",
    latest,
    change: from && latest.stored ? { from: from.id, to: latest.id } : null,
    error,
  };
}

const hasDrift = (d: Device) => {
  const l = review(d.attempts, seen[d.name]).latest;
  return !!l && seen[d.name] !== undefined && seen[d.name] !== l.sha;
};

export function age(iso: string, now = Date.now()): string {
  const min = Math.floor((now - Date.parse(iso)) / 60000);
  if (Number.isNaN(min)) return "unknown";
  if (min < 1) return "just now";
  if (min < 60) return `${min} min ago`;
  if (min < 24 * 60) return `${Math.floor(min / 60)} h ago`;
  const days = Math.floor(min / 1440);
  return `${days} day${days === 1 ? "" : "s"} ago`;
}

// rbo's unified diff as rows. It compares the raw exports, so the timestamp
// lines that differ in every one are dropped here, and hunks left with no
// change go with them.
export function diffRows(text: string): { tag: string; text: string }[] {
  const hunks: { tag: string; text: string }[][] = [];
  for (const l of text.split("\n")) {
    if (l.startsWith("@@")) hunks.push([]);
    else if (hunks.length && /^[-+ ]/.test(l) && !isVolatile(l.slice(1))) {
      hunks[hunks.length - 1].push({ tag: l[0], text: l.slice(1) });
    }
  }
  return hunks
    .filter((h) => h.some((r) => r.tag !== " "))
    .flatMap((h, i) => (i ? [{ tag: "@", text: "⋯" }, ...h] : h));
}

const PRESETS: Record<string, string> = { "": "off", "0 * * * *": "hourly", "0 3 * * *": "daily", "0 3 * * 0": "weekly" };
const LABELS: Record<string, string> = { off: "No schedule", hourly: "Every hour", daily: "Every day, 03:00 UTC", weekly: "Sundays, 03:00 UTC" };

// Reviewed config hash per device name.
let seen: Record<string, string> = {};
let fleet: Fleet = { devices: [], command: null, locked: false, scheduler: null };
let pass: string | null = null; // rbo's key passphrase, kept only while the panel is open
let busy = false;
let shown = 0; // the newest diff asked for wins

const $ = (id: string) => document.getElementById(id)!;
const status = (m: string) => ($("bakStatus").textContent = m);
const saveSeen = () => invoke("blob_save", { key: "backup_seen", data: JSON.stringify(seen) });

async function load() {
  fleet = await invoke<Fleet>("backup_fleet");
  const raw = await invoke<string>("blob_load", { key: "backup_seen" });
  seen = raw ? JSON.parse(raw) : {};
  // The first config of a device is the starting point, not a change.
  let added = false;
  for (const d of fleet.devices) {
    const first = review(d.attempts, undefined).latest;
    if (first && seen[d.name] === undefined) {
      seen[d.name] = first.sha;
      added = true;
    }
  }
  if (added) await saveSeen();
}

async function rbo(name: string, action: Record<string, string>): Promise<string | null> {
  if (fleet.locked && pass === null) {
    pass = await askSecret("Backup key passphrase", "router-backup's key is protected. The passphrase is forgotten when you close the panel.");
    if (pass === null) return null;
  }
  try {
    return await invoke<string>("backup_run", { name, action, pass });
  } catch (e) {
    pass = null; // it may have been the wrong one
    throw e;
  }
}

// One rbo command at a time: they all rewrite the same inventory file.
async function act(what: string, run: () => Promise<string | null>): Promise<string | null> {
  if (busy) return null;
  busy = true;
  status(what);
  render();
  try {
    const out = await run();
    if (out === null) status("");
    return out;
  } catch (e) {
    status(`${e}`);
    return null;
  } finally {
    busy = false;
    render();
  }
}

async function backUp(d: Device) {
  const out = await act(`Backing up ${d.name}…`, () => rbo(d.name, { op: "backup" }));
  const failed = out === null ? $("bakStatus").textContent : "";
  await refresh();
  status(out === null ? failed || "" : `${d.name}: backed up${hasDrift(fleet.devices.find((x) => x.name === d.name) ?? d) ? ", config changed" : ""}`);
}

async function schedule(d: Device, when: string) {
  const out = await act(`Setting the schedule for ${d.name}…`, () => rbo(d.name, { op: "schedule", when }));
  const failed = $("bakStatus").textContent;
  await refresh();
  status(out === null ? failed || "" : `${d.name}: ${LABELS[when]}`);
}

async function showChange(d: Device, c: { from: string; to: string }) {
  const n = ++shown;
  const out = await act(`Comparing ${d.name}…`, () => rbo(d.name, { op: "diff", ...c }));
  if (out === null || n !== shown) return;
  const view = $("bakDiff");
  view.replaceChildren(
    ...diffRows(out).map((r) => {
      const div = document.createElement("div");
      div.className = r.tag === "+" ? "cfg-add" : r.tag === "-" ? "cfg-del" : "bak-ctx";
      div.textContent = r.tag === "@" ? r.text : `${r.tag} ${r.text}`;
      return div;
    }),
  );
  if (!view.childElementCount) view.textContent = "No differences.";
  status(`${d.name}: ${c.from} → ${c.to}`);
}

async function markReviewed(d: Device, sha: string) {
  seen[d.name] = sha;
  try {
    await saveSeen();
    status(`${d.name}: marked as reviewed`);
  } catch (e) {
    status(`${e}`);
  }
  render();
}

function button(label: string, run: () => void, disabled = busy): HTMLButtonElement {
  const b = document.createElement("button");
  b.textContent = label;
  b.disabled = disabled;
  b.addEventListener("click", run);
  return b;
}

function el(tag: string, cls: string, text: string): HTMLElement {
  const e = document.createElement(tag);
  e.className = cls;
  e.textContent = text;
  return e;
}

function row(d: Device): HTMLElement {
  const r = review(d.attempts, seen[d.name]);
  const box = el("div", "bak-row", "");
  const head = el("div", "bak-head", "");
  head.append(el("span", "bak-name", d.name), el("span", "bak-host", [d.host, d.site].filter(Boolean).join(" · ")));
  const drift = hasDrift(d);
  if (drift) head.append(el("span", "bak-badge", "Changed"));
  if (r.state === "failed") head.append(el("span", "bak-badge", "Failed"));

  const when = r.latest ? `Last backup ${age(r.latest.at)}` : "No backup yet";
  box.append(head, el("div", "bak-when", r.error ? `${when}. Latest attempt failed: ${r.error}` : when));

  const acts = el("div", "bak-acts", "");
  const noCmd = !fleet.command;
  acts.append(button("Back up now", () => void backUp(d), busy || noCmd));
  if (r.change) acts.append(button(drift ? "Show what changed" : "Show last change", () => void showChange(d, r.change!), busy || noCmd));
  if (drift) acts.append(button("Mark as reviewed", () => void markReviewed(d, r.latest!.sha)));
  const sel = document.createElement("select");
  sel.setAttribute("aria-label", `Schedule for ${d.name}`);
  sel.disabled = busy || noCmd;
  const cur = PRESETS[d.schedule];
  if (!cur) sel.add(new Option(`Custom: ${d.schedule}`, "", true, true));
  for (const [v, l] of Object.entries(LABELS)) sel.add(new Option(l, v, v === cur, v === cur));
  sel.addEventListener("change", () => sel.value && void schedule(d, sel.value));
  acts.append(sel);
  box.append(acts);
  return box;
}

function render() {
  const n = fleet.devices.filter(hasDrift).length;
  $("sbDrift").textContent = `${n} device${n === 1 ? "" : "s"} changed`;
  $("sbDrift").classList.toggle("hidden", !n);
  const list = $("bakList");
  list.replaceChildren(...fleet.devices.map(row));
  if (!fleet.devices.length) {
    list.append(el("div", "tree-empty", "No devices yet. Add one in a shell tab: router-backup add <name> <ip> <mikrotik|cisco|unifi> <user>"));
  }
  const notes: string[] = [];
  if (!fleet.command) notes.push("The router-backup command was not found. Choose where it is to back up, schedule or compare.");
  if (fleet.scheduler === false && fleet.devices.some((d) => d.schedule)) {
    notes.push("Schedules are set, but nothing is running them. Start “router-backup scheduler”.");
  }
  $("bakNote").textContent = notes.join(" ");
  $("bakNote").classList.toggle("hidden", !notes.length);
  $("bakLocate").classList.toggle("primary", !fleet.command);
}

async function refresh() {
  try {
    await load();
  } catch (e) {
    fleet = { ...fleet, devices: [] };
    status(`${e}`);
  }
  render();
}

async function locate() {
  const p = await askText(
    "Location of router-backup",
    "Full path to the command, for example ~/rbo/.venv/bin/router-backup written out in full. Leave empty to look in the usual places.",
    fleet.command ?? "",
  );
  if (p === null) return;
  try {
    await invoke("backup_locate", { path: p.trim() });
    status("");
  } catch (e) {
    status(`${e}`);
    return;
  }
  await refresh();
}

export function openBackups() {
  $("bakModal").classList.remove("hidden");
  $("bakDiff").textContent = "";
  status("");
  void refresh();
}

export function initBackups() {
  $("bakClose").addEventListener("click", () => {
    pass = null;
    shown++;
    $("bakDiff").textContent = "";
    $("bakModal").classList.add("hidden");
  });
  $("sbDrift").addEventListener("click", openBackups);
  void load().then(render, () => {}); // a problem is reported when the panel is opened
  $("bakRefresh").addEventListener("click", () => void refresh());
  $("bakLocate").addEventListener("click", () => void locate());
}
