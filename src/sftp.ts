import { invoke } from "@tauri-apps/api/core";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { latest } from "./focus";

interface Entry {
  name: string;
  is_dir: boolean;
  size: number;
}

// The connection the panel was opened for. `via` is the tab id: the backend
// rides that tab's authenticated connection when it can, so password and
// jump-host sessions work without a second login.
export interface SftpTarget {
  via: string;
  host: string;
  user?: string;
  port?: number;
  legacy: boolean;
  jump?: string;
}

let target: SftpTarget | null = null;
let path = ".";

const $ = (id: string) => document.getElementById(id)!;

function status(msg: string) {
  $("sftpStatus").textContent = msg;
}

function human(n: number): string {
  if (n < 1024) return `${n} B`;
  const u = ["KB", "MB", "GB", "TB"];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < u.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(1)} ${u[i]}`;
}

// Join a remote path segment, keeping "." relative to the remote home.
function join(base: string, name: string): string {
  if (base === "." || base === "") return name;
  return base.endsWith("/") ? base + name : base + "/" + name;
}

function parent(p: string): string {
  if (p === "." || p === "/" || p === "") return p;
  const trimmed = p.replace(/\/+$/, "");
  const i = trimmed.lastIndexOf("/");
  if (i < 0) return "."; // was a single relative segment
  return i === 0 ? "/" : trimmed.slice(0, i);
}

const listing = latest();

async function refresh() {
  if (!target) return;
  ($("sftpPath") as HTMLInputElement).value = path;
  status("listing…");
  const n = listing.begin();
  try {
    const entries = await invoke<Entry[]>("sftp_list", { req: target, path });
    if (!listing.isCurrent(n)) return; // a newer listing (or a close) superseded this one
    renderList(entries);
    status(`${entries.length} items`);
  } catch (e) {
    if (!listing.isCurrent(n)) return;
    renderList([]);
    status(`${e}`);
  }
}

function renderList(entries: Entry[]) {
  const list = $("sftpList");
  list.innerHTML = "";
  for (const e of entries) {
    const row = document.createElement("div");
    row.className = "sftp-row" + (e.is_dir ? " dir" : "");

    const name = document.createElement("span");
    name.className = "sftp-name";
    name.textContent = (e.is_dir ? "📁 " : "📄 ") + e.name;
    if (e.is_dir) {
      name.addEventListener("click", () => {
        path = join(path, e.name);
        void refresh();
      });
    }

    const size = document.createElement("span");
    size.className = "sftp-size";
    size.textContent = e.is_dir ? "" : human(e.size);

    row.appendChild(name);
    row.appendChild(size);

    if (!e.is_dir) {
      const dl = document.createElement("button");
      dl.className = "sftp-dl";
      dl.textContent = "↓";
      dl.title = "download to local dir below";
      dl.addEventListener("click", () => void download(e.name));
      row.appendChild(dl);
    }
    list.appendChild(row);
  }
}

async function download(name: string) {
  if (!target) return;
  const localDir = ($("sftpLocal") as HTMLInputElement).value.trim();
  if (!localDir) {
    status("set a local directory below first");
    return;
  }
  const local = localDir.endsWith("/") ? localDir + name : localDir + "/" + name;
  status(`downloading ${name}…`);
  try {
    await invoke("sftp_get", { req: target, remote: join(path, name), local });
    status(`downloaded → ${local}`);
  } catch (e) {
    status(`${e}`);
  }
}

async function upload() {
  if (!target) return;
  const local = ($("sftpLocal") as HTMLInputElement).value.trim();
  if (!local) {
    status("enter a local file path below to upload");
    return;
  }
  const name = local.split("/").pop() || local;
  status(`uploading ${name}…`);
  try {
    await invoke("sftp_put", { req: target, local, remote: join(path, name) });
    status(`uploaded ${name} → ${path}`);
    void refresh();
  } catch (e) {
    status(`${e}`);
  }
}

export function openSftp(t: SftpTarget) {
  target = t;
  path = ".";
  $("sftpModal").classList.remove("hidden");
  void refresh();
}

function close() {
  $("sftpModal").classList.add("hidden");
  target = null;
  listing.invalidate();
}

async function uploadDropped(paths: string[]) {
  if (!target) return;
  for (const local of paths) {
    const name = local.split("/").pop() || local;
    status(`uploading ${name}…`);
    try {
      await invoke("sftp_put", { req: target, local, remote: join(path, name) });
    } catch (e) {
      status(`${name}: ${e}`);
      return;
    }
  }
  status(`uploaded ${paths.length} file(s) → ${path}`);
  void refresh();
}

// Wire the static controls once at startup.
export function initSftp() {
  $("sftpClose").addEventListener("click", close);

  // Drag files onto the window while the SFTP panel is open to upload them.
  void getCurrentWebview().onDragDropEvent((e) => {
    const open = !$("sftpModal").classList.contains("hidden");
    if (!open || !target) return;
    if (e.payload.type === "drop") void uploadDropped(e.payload.paths);
  });

  $("sftpUp").addEventListener("click", () => {
    path = parent(path);
    void refresh();
  });
  $("sftpGo").addEventListener("click", () => {
    path = ($("sftpPath") as HTMLInputElement).value.trim() || ".";
    void refresh();
  });
  ($("sftpPath") as HTMLInputElement).addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      path = ($("sftpPath") as HTMLInputElement).value.trim() || ".";
      void refresh();
    }
  });
  $("sftpUpload").addEventListener("click", () => void upload());
}
