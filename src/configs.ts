import { invoke } from "@tauri-apps/api/core";
import { diffStats } from "./diff";
import { stripVolatile } from "./capture";
import { isSealed, readEvidence, sealedPassphrase } from "./evidence";

// Config snapshots + diff. Snapshot captures the active tab's scrollback (run
// `show run` / `/export` first, or via a macro), saves it under the 0700
// configs dir, and diffs any two snapshots so a maintenance-window change is
// visible line by line. Reuses the device-awareness + evidence infrastructure.
interface EvidenceFile {
  name: string;
  path: string;
  size: number;
  mtime: number;
}

let getSnapshot: () => { host: string; text: string } | null = () => null;

// The two snapshots selected for diffing (base → compare).
let baseName: string | null = null;
let compareName: string | null = null;

const $ = (id: string) => document.getElementById(id)!;
const status = (m: string) => ($("cfgStatus").textContent = m);

async function snapshotNow() {
  const snap = getSnapshot();
  if (!snap || !snap.text.trim()) {
    status("no active session (or empty scrollback) to snapshot");
    return;
  }
  try {
    await invoke<string>("snapshot_save", { host: snap.host, text: snap.text });
    status(`snapshot saved for ${snap.host}`);
    void list();
  } catch (e) {
    status(`${e}`);
  }
}

async function list() {
  const listEl = $("cfgList");
  listEl.innerHTML = "";
  let files: EvidenceFile[];
  try {
    files = await invoke<EvidenceFile[]>("evidence_list", { kind: "configs" });
  } catch (e) {
    status(`${e}`);
    return;
  }
  if (files.length === 0) {
    const e = document.createElement("div");
    e.className = "tree-empty";
    e.textContent = "no snapshots yet — run a config command, then snapshot";
    listEl.appendChild(e);
    return;
  }
  for (const f of files) {
    const row = document.createElement("div");
    row.className = "snip-row";
    const tagBase = f.name === baseName ? " A" : f.name === compareName ? " B" : "";

    const name = document.createElement("span");
    name.className = "snip-name";
    name.textContent = (isSealed(f.name) ? "🔒 " : "") + f.name;
    if (tagBase) {
      const tg = document.createElement("span");
      tg.className = "snip-tag";
      tg.textContent = tagBase.trim() === "A" ? "base (A)" : "compare (B)";
      name.appendChild(tg);
    }
    name.title = "click to pick for diff (A then B)";
    name.addEventListener("click", () => pick(f.name));

    const rev = document.createElement("button");
    rev.className = "snip-send";
    rev.textContent = "⤤";
    rev.title = "reveal in Finder";
    rev.addEventListener("click", async () => {
      try {
        await invoke("evidence_reveal", { kind: "configs", name: f.name });
      } catch (e) {
        status(`${e}`);
      }
    });

    row.appendChild(name);
    row.appendChild(rev);
    listEl.appendChild(row);
  }
}

// Pick cycle: first pick = A, second = B (then diff), third resets to a new A.
function pick(name: string) {
  if (!baseName || (baseName && compareName)) {
    baseName = name;
    compareName = null;
    $("cfgDiff").textContent = "";
  } else if (name !== baseName) {
    compareName = name;
  }
  void list();
  if (baseName && compareName) void renderDiff();
}

async function renderDiff() {
  if (!baseName || !compareName) return;
  try {
    // One passphrase prompt covers both sides when either is sealed.
    const pass = await sealedPassphrase([baseName, compareName]);
    if (pass === null) return;
    const [a, b] = await Promise.all([
      readEvidence("configs", baseName, pass),
      readEvidence("configs", compareName, pass),
    ]);
    // Ignore lines that change on every capture (timestamps, byte counts).
    const { lines, added, removed } = diffStats(stripVolatile(a), stripVolatile(b));
    const view = $("cfgDiff");
    view.innerHTML = "";
    for (const l of lines) {
      if (l.tag === " ") continue; // changed lines only — configs are large
      const div = document.createElement("div");
      div.className = l.tag === "+" ? "cfg-add" : "cfg-del";
      div.textContent = (l.tag === "+" ? "+ " : "- ") + l.text;
      view.appendChild(div);
    }
    if (added + removed === 0) view.textContent = "no differences";
    status(`diff: +${added} −${removed}`);
  } catch (e) {
    status(`${e}`);
  }
}

// Open the panel straight onto a diff of two named snapshots (change window).
export function showDiff(base: string, compare: string) {
  baseName = base;
  compareName = compare;
  $("cfgModal").classList.remove("hidden");
  void list();
  void renderDiff();
}

export function openConfigs() {
  $("cfgModal").classList.remove("hidden");
  void list();
}

function close() {
  $("cfgModal").classList.add("hidden");
}

export function initConfigs(deps: { getSnapshot: () => { host: string; text: string } | null }) {
  getSnapshot = deps.getSnapshot;
  $("cfgClose").addEventListener("click", close);
  $("cfgSnap").addEventListener("click", () => void snapshotNow());
}
