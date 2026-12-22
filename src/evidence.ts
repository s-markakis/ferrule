import { invoke } from "@tauri-apps/api/core";
import { askSecret } from "./ask";

interface ChainReport {
  entries: number;
  broken: number | null;
  changed: string[];
  missing: string[];
  unlisted: string[];
  signed: number | null;
  signed_at: string;
  signature_error: string;
  fingerprint: string;
}

// The verdict first, then every file it is about.
export function chainText(r: ChainReport): string {
  const some = (n: number, what: string) => `${n} ${what}${n === 1 ? "" : "s"}`;
  const out: string[] = [];
  if (r.broken) out.push(`ALTERED: line ${r.broken} of chain.jsonl doesn't follow from the one before it. Nothing from there on can be trusted.`);
  if (r.signature_error) out.push(`SIGNATURE NOT VALID: ${r.signature_error}.`);
  if (r.changed.length) out.push(`CHANGED since it was captured:\n  ${r.changed.join("\n  ")}`);
  if (r.missing.length) out.push(`MISSING:\n  ${r.missing.join("\n  ")}`);
  if (!out.length) out.push(r.entries ? `OK: ${some(r.entries, "file")} exactly as captured.` : "No evidence captured yet.");
  if (r.signed) {
    out.push(`Signed up to entry ${r.signed}, ${r.signed_at}.${r.entries > r.signed ? ` ${some(r.entries - r.signed, "newer file")} not signed yet.` : ""}`);
  } else if (r.entries && !r.signature_error) {
    out.push("Not signed. Without a signature, someone who can write to this folder could rebuild the chain.");
  }
  if (r.unlisted.length) out.push(`Not in the chain (still being written, or from before ferrule kept one):\n  ${r.unlisted.join("\n  ")}`);
  if (r.fingerprint) out.push(`Signing key SHA-256:\n  ${r.fingerprint}`);
  return out.join("\n\n");
}

async function verifyChain() {
  status("checking…");
  try {
    $("evView").textContent = chainText(await invoke<ChainReport>("chain_verify"));
    status("");
  } catch (e) {
    status(`${e}`);
  }
}

async function signChain() {
  try {
    const first = !(await invoke<boolean>("chain_has_key"));
    const pass = await askSecret("Sign evidence", first ? "Choose a passphrase for a new signing key. Every signature will need it." : "Enter the signing key's passphrase.");
    if (!pass) return;
    if (first && (await askSecret("Sign evidence", "Type the passphrase again.")) !== pass) return void status("the passphrases differ; nothing was signed");
    status("signing…");
    $("evView").textContent = chainText(await invoke<ChainReport>("chain_sign", { passphrase: pass }));
    status("signed");
  } catch (e) {
    status(`${e}`);
  }
}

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
  $("evVerify").addEventListener("click", () => void verifyChain());
  $("evSign").addEventListener("click", () => void signChain());
  const tabs = $("evTabs");
  tabs.addEventListener("click", (e) => {
    const t = e.target as HTMLElement;
    if (!t.dataset.kind) return;
    kind = t.dataset.kind as Kind;
    for (const b of tabs.querySelectorAll("button")) b.classList.toggle("active", b === t);
    void list();
  });
}
