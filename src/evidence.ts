import { invoke } from "@tauri-apps/api/core";
import { askSecret } from "./ask";

// Browse the session logs and asciinema casts ferrule has captured, without
// leaving the app — list, view a log's tail, reveal in Finder, and copy the
// `asciinema play` command for a cast.
interface EvidenceFile {
  name: string;
  path: string;
  size: number;
  mtime: number;
}

type Kind = "logs" | "casts";

// Sealed evidence (name ends .qsafe) is encrypted to the vault key; reading it
// back needs the vault passphrase, which is asked for per read and not kept.
export const isSealed = (name: string) => name.endsWith(".qsafe");

export async function sealedPassphrase(names: string[]): Promise<string | null | undefined> {
  if (!names.some(isSealed)) return undefined; // nothing sealed: no prompt
  return askSecret("Sealed evidence", "Enter the vault passphrase to decrypt it for viewing.");
}

export async function readEvidence(kind: string, name: string, passphrase?: string | null): Promise<string> {
  return invoke<string>("evidence_read", { kind, name, passphrase: passphrase ?? null });
}
let kind: Kind = "logs";

const $ = (id: string) => document.getElementById(id)!;
const status = (m: string) => ($("evStatus").textContent = m);

function human(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

async function list() {
  const listEl = $("evList");
  listEl.innerHTML = "";
  $("evView").textContent = "";
  let files: EvidenceFile[];
  try {
    files = await invoke<EvidenceFile[]>("evidence_list", { kind });
  } catch (e) {
    status(`list failed: ${e}`);
    return;
  }
  if (files.length === 0) {
    const e = document.createElement("div");
    e.className = "tree-empty";
    e.textContent = `no ${kind} captured yet`;
    listEl.appendChild(e);
    return;
  }
  status(`${files.length} ${kind}`);
  for (const f of files) {
    const row = document.createElement("div");
    row.className = "snip-row";

    const name = document.createElement("span");
    name.className = "snip-name";
    name.textContent = (isSealed(f.name) ? "🔒 " : "") + f.name;
    const tag = document.createElement("span");
    tag.className = "snip-tag";
    tag.textContent = `${human(f.size)} · ${new Date(f.mtime * 1000).toLocaleString()}`;
    name.appendChild(tag);
    name.title = kind === "logs" ? "view tail" : "copy play command";
    name.addEventListener("click", () => void openFile(f));

    const rev = document.createElement("button");
    rev.className = "snip-send";
    rev.textContent = "⤤";
    rev.title = "reveal in Finder";
    rev.addEventListener("click", async () => {
      try {
        await invoke("evidence_reveal", { kind, name: f.name });
      } catch (e) {
        status(`${e}`);
      }
    });

    row.appendChild(name);
    row.appendChild(rev);
    listEl.appendChild(row);
  }
}

async function openFile(f: EvidenceFile) {
  if (kind === "casts" && isSealed(f.name)) {
    $("evView").textContent =
      `sealed cast — decrypt it first:\n\n  qsafe decrypt --key-file <vault_key.bin> "${f.path}" out.cast`;
    status(`sealed: ${f.name}`);
    return;
  }
  if (kind === "casts") {
    const cmd = `asciinema play ${f.path}`;
    try {
      await navigator.clipboard.writeText(cmd);
      status(`copied: ${cmd}`);
    } catch {
      status(cmd);
    }
    $("evView").textContent = `${cmd}\n\n(cast — play in a terminal, or 'agg ${f.name} out.gif' for a GIF)`;
    return;
  }
  try {
    const pass = await sealedPassphrase([f.name]);
    if (pass === null) return; // prompt dismissed
    $("evView").textContent = await readEvidence(kind, f.name, pass);
    status(`viewing ${f.name}`);
  } catch (e) {
    status(`read failed: ${e}`);
  }
}

export function openEvidence() {
  $("evModal").classList.remove("hidden");
  void list();
}

function close() {
  $("evModal").classList.add("hidden");
}

export function initEvidence() {
  $("evClose").addEventListener("click", close);
  const tabs = $("evTabs");
  tabs.addEventListener("click", (e) => {
    const t = e.target as HTMLElement;
    if (!t.dataset.kind) return;
    kind = t.dataset.kind as Kind;
    for (const b of tabs.querySelectorAll("button")) b.classList.toggle("active", b === t);
    void list();
  });
}
