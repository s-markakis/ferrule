import { invoke } from "@tauri-apps/api/core";
import { latest } from "./focus";

// SSH port-forward / SOCKS tunnels, riding the active SSH tab's connection (so
// you don't re-enter the target): local (-L), remote (-R), dynamic SOCKS (-D).
// A pivot aid for authorized engagements — the forwards run headless under the
// system ssh.
interface TunnelInfo {
  id: string;
  kind: string;
  spec: string;
  target: string;
  shared: boolean; // rides the tab's own connection (ends when the tab closes)
}

interface SshTarget {
  via: string; // the tab id whose connection the tunnel rides
  host: string;
  user?: string;
  port?: number;
  legacy: boolean;
  jump?: string;
}

let getActiveSsh: () => SshTarget | null = () => null;

const $ = (id: string) => document.getElementById(id)!;
const status = (m: string) => ($("tunStatus").textContent = m);

const listing = latest();

async function refresh() {
  const list = $("tunList");
  const n = listing.begin();
  let tunnels: TunnelInfo[];
  try {
    tunnels = await invoke<TunnelInfo[]>("tunnel_list");
  } catch (e) {
    if (listing.isCurrent(n)) status(`${e}`);
    return;
  }
  // Clear only now, and only for the newest refresh: two overlapping refreshes
  // (double-click, add while loading) used to both append, duplicating rows.
  if (!listing.isCurrent(n)) return;
  list.innerHTML = "";
  if (tunnels.length === 0) {
    const e = document.createElement("div");
    e.className = "tree-empty";
    e.textContent = "no active tunnels";
    list.appendChild(e);
    return;
  }
  for (const t of tunnels) {
    const row = document.createElement("div");
    row.className = "snip-row";
    const name = document.createElement("span");
    name.className = "snip-name";
    name.textContent = `${flag(t.kind)} ${t.spec}`;
    const tag = document.createElement("span");
    tag.className = "snip-tag";
    tag.textContent = `${t.kind} · ${t.target}${t.shared ? " · on tab" : ""}`;
    name.appendChild(tag);
    const del = document.createElement("button");
    del.className = "snip-del";
    del.textContent = "×";
    del.title = "close tunnel";
    del.addEventListener("click", async () => {
      try {
        await invoke("tunnel_close", { id: t.id });
      } catch (e) {
        status(`${e}`);
      }
      void refresh();
    });
    row.appendChild(name);
    row.appendChild(del);
    list.appendChild(row);
  }
}

function flag(kind: string): string {
  return kind === "local" ? "-L" : kind === "remote" ? "-R" : "-D";
}

function syncForm() {
  const kind = ($("tunKind") as HTMLSelectElement).value;
  // Dynamic (SOCKS) has no destination.
  ($("tunDest") as HTMLInputElement).disabled = kind === "dynamic";
}

async function add() {
  const ssh = getActiveSsh();
  if (!ssh) {
    status("open an SSH tab first — the tunnel rides its connection");
    return;
  }
  const kind = ($("tunKind") as HTMLSelectElement).value;
  const bind = ($("tunBind") as HTMLInputElement).value.trim();
  const dest = ($("tunDest") as HTMLInputElement).value.trim();
  if (!bind) {
    status("bind address:port required");
    return;
  }
  if (kind !== "dynamic" && !dest) {
    status("destination host:port required");
    return;
  }
  try {
    await invoke("tunnel_open", {
      req: {
        kind,
        bind,
        dest: kind === "dynamic" ? null : dest,
        host: ssh.host,
        user: ssh.user ?? null,
        port: ssh.port ?? null,
        legacy: ssh.legacy,
        jump: ssh.jump ?? null,
        via: ssh.via,
      },
    });
    status(`opened ${flag(kind)} ${bind}`);
    void refresh();
  } catch (e) {
    status(`${e}`);
  }
}

export function openTunnels() {
  const ssh = getActiveSsh();
  ($("tunVia") as HTMLElement).textContent = ssh
    ? `via ${ssh.user ? ssh.user + "@" : ""}${ssh.host}`
    : "no active SSH tab";
  $("tunModal").classList.remove("hidden");
  syncForm();
  void refresh();
}

function close() {
  $("tunModal").classList.add("hidden");
}

export function initTunnels(deps: { getActiveSsh: () => SshTarget | null }) {
  getActiveSsh = deps.getActiveSsh;
  $("tunClose").addEventListener("click", close);
  $("tunAdd").addEventListener("click", () => void add());
  $("tunRefresh").addEventListener("click", () => void refresh());
  ($("tunKind") as HTMLSelectElement).addEventListener("change", syncForm);
}
