import { invoke } from "@tauri-apps/api/core";
import type { Env, Flow, Spec } from "./types";
import { parseFraming, parseTarget, specTitle } from "./types";

// The "New session" dialog: one form for every transport.
export type ConnectKind = "ssh" | "telnet" | "tcp" | "serial" | "local";

export interface ConnectForm {
  kind: ConnectKind;
  host: string;
  port: string;
  user: string;
  jump: string;
  legacy: boolean;
  path: string;
  baud: string;
  framing: string;
  flow: Flow;
}

// The session the form describes, or a sentence saying what's wrong with it.
export function buildSpec(f: ConnectForm): Spec | string {
  if (f.kind === "local") return { kind: "local" };
  if (f.kind === "serial") {
    if (!f.path) return "Choose a serial port.";
    const baud = Number(f.baud);
    if (!Number.isInteger(baud) || baud <= 0) return "The baud rate must be a whole number, e.g. 9600.";
    const framing = f.framing.trim().toUpperCase() || "8N1";
    if (!parseFraming(framing)) return "The framing isn't valid. Use e.g. 8N1, 7E1 or 8N2.";
    return { kind: "serial", path: f.path, baud, framing, flow: f.flow };
  }
  const t = parseTarget(f.host);
  if (!t.host) return "Enter a host name or IP address.";
  let port = t.port;
  if (f.port.trim()) {
    port = Number(f.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return "The port must be a number from 1 to 65535.";
  }
  if (f.kind === "ssh") {
    return { kind: "ssh", host: t.host, user: f.user.trim() || t.user, port, legacy: f.legacy, jump: f.jump.trim() || undefined };
  }
  const telnet = f.kind === "telnet";
  if (!port && !telnet) return "A raw TCP session needs a port.";
  return { kind: "tcp", host: t.host, port: port ?? 23, telnet };
}

export interface ConnectResult {
  spec: Spec;
  title: string;
  env: Env;
  save: boolean;
  folder?: string;
}

const $ = (id: string) => document.getElementById(id)!;
const val = (id: string) => (document.getElementById(id) as HTMLInputElement | HTMLSelectElement).value;
const on = (id: string) => (document.getElementById(id) as HTMLInputElement).checked;

let kind: ConnectKind = "ssh";
let folders: () => string[] = () => [];

function setKind(k: ConnectKind) {
  kind = k;
  for (const b of $("connKind").querySelectorAll("button")) {
    b.classList.toggle("active", b.dataset.kind === k);
    b.setAttribute("aria-pressed", String(b.dataset.kind === k));
  }
  for (const row of $("connModal").querySelectorAll<HTMLElement>("[data-for]")) {
    row.classList.toggle("hidden", !row.dataset.for!.split(" ").includes(k));
  }
  (document.getElementById("connPort") as HTMLInputElement).placeholder =
    { ssh: "22", telnet: "23" }[k as string] ?? "required";
  $("connError").textContent = "";
}

export async function rescanPorts() {
  const sel = $("serialPort") as HTMLSelectElement;
  const add = (text: string, value: string) => {
    const o = document.createElement("option");
    o.textContent = text;
    o.value = value;
    sel.appendChild(o);
  };
  const before = sel.value;
  try {
    const ports = await invoke<string[]>("list_serial_ports");
    sel.replaceChildren();
    for (const p of ports) add(p.replace(/^\/dev\//, ""), p);
    if (ports.length === 0) add("No serial ports found", "");
    else if (ports.includes(before)) sel.value = before;
  } catch (e) {
    sel.replaceChildren();
    add(`Scan failed: ${e}`, "");
  }
}

export function openConnect(k: ConnectKind = kind) {
  setKind(k);
  $("connFolders").replaceChildren(
    ...folders().map((f) => {
      const o = document.createElement("option");
      o.value = f;
      return o;
    })
  );
  void rescanPorts();
  $("connModal").classList.remove("hidden");
  (k === "serial" ? $("serialPort") : k === "local" ? $("connGo") : $("target")).focus();
}

function close() {
  $("connModal").classList.add("hidden");
}

export function initConnect(d: { open: (r: ConnectResult) => void; folders: () => string[] }) {
  folders = d.folders;
  const submit = () => {
    const spec = buildSpec({
      kind,
      host: val("target"),
      port: val("connPort"),
      user: val("connUser"),
      jump: val("jump"),
      legacy: on("legacy"),
      path: val("serialPort"),
      baud: val("baud"),
      framing: val("framing"),
      flow: val("flow") as Flow,
    });
    if (typeof spec === "string") {
      $("connError").textContent = spec;
      return;
    }
    close();
    d.open({
      spec,
      title: val("connName").trim() || specTitle(spec),
      env: val("connEnv") as Env,
      save: on("connSave"),
      folder: val("connFolder").trim() || undefined,
    });
    // The name belongs to one device; don't carry it into the next session.
    (document.getElementById("connName") as HTMLInputElement).value = "";
  };
  $("connKind").addEventListener("click", (e) => {
    const k = (e.target as HTMLElement).closest("button")?.dataset.kind;
    if (k) setKind(k as ConnectKind);
  });
  $("connSave").addEventListener("change", () => $("connFolderRow").classList.toggle("hidden", !on("connSave")));
  $("connModal").addEventListener("keydown", (e) => {
    if (e.key === "Enter" && (e.target as HTMLElement).tagName === "INPUT") {
      e.preventDefault();
      submit();
    }
  });
  $("connGo").addEventListener("click", submit);
  $("connCancel").addEventListener("click", close);
  $("connClose").addEventListener("click", close);
  $("rescan").addEventListener("click", () => void rescanPorts());
}
