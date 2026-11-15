// A live session's connection parameters. The tag decides which backend
// command opens it; the frontend never stores secrets here.
export type Spec =
  | { kind: "local" }
  | { kind: "ssh"; host: string; user?: string; port?: number; legacy: boolean; jump?: string }
  | { kind: "serial"; path: string; baud: number; framing?: string; flow?: Flow }
  // Telnet or a raw TCP socket (a terminal server's console port). Cleartext.
  | { kind: "tcp"; host: string; port: number; telnet: boolean };

export type Flow = "none" | "software" | "hardware";

// Visual environment tag for a saved session — a colour cue so you can see at a
// glance whether the tab in front of you is prod or a lab box.
export type Env = "prod" | "lab" | "staging" | "";

// Mirrors the Rust SavedSession (sessions.rs) — the TOML tree rows.
export interface SavedSession {
  name: string;
  folder?: string;
  kind: "local" | "ssh" | "serial" | "tcp";
  host?: string;
  user?: string;
  port?: number;
  legacy?: boolean;
  jump?: string; // ssh ProxyJump target (user@host[:port]) — passed as -J
  path?: string;
  baud?: number;
  framing?: string; // serial framing, e.g. "8N1"
  flow?: Flow;
  telnet?: boolean; // tcp kind: telnet negotiation vs a raw socket
  autolog?: boolean; // start logging automatically when opened from the tree
  env?: Env; // prod / lab / staging colour cue
}

// Canonical vault key for an SSH target — the same string whether we're storing
// a password or looking one up at connect time. Non-SSH specs have no key.
export function sshKey(spec: Spec): string | null {
  if (spec.kind !== "ssh") return null;
  return `${spec.user ?? ""}@${spec.host}:${spec.port ?? 22}`;
}

export function specTitle(spec: Spec): string {
  switch (spec.kind) {
    case "local":
      return "local";
    case "ssh":
      return `${spec.user ? spec.user + "@" : ""}${spec.host}${spec.port ? ":" + spec.port : ""}`;
    case "serial":
      return `${spec.path.replace(/^\/dev\//, "")}@${spec.baud}`;
    case "tcp":
      return `${spec.telnet ? "telnet" : "tcp"}://${spec.host}:${spec.port}`;
  }
}

export function specToSaved(spec: Spec, name: string, folder?: string): SavedSession {
  const s: SavedSession = { name, folder, kind: spec.kind };
  if (spec.kind === "ssh") {
    s.host = spec.host;
    s.user = spec.user;
    s.port = spec.port;
    s.legacy = spec.legacy;
    s.jump = spec.jump;
  } else if (spec.kind === "serial") {
    s.path = spec.path;
    s.baud = spec.baud;
    s.framing = spec.framing;
    s.flow = spec.flow;
  } else if (spec.kind === "tcp") {
    s.host = spec.host;
    s.port = spec.port;
    s.telnet = spec.telnet;
  }
  return s;
}

// Parse a connect-bar target "user@host:port"; user and port are optional.
export function parseTarget(raw: string): { host: string; user?: string; port?: number } {
  let s = raw.trim();
  let user: string | undefined;
  const at = s.lastIndexOf("@");
  if (at >= 0) {
    user = s.slice(0, at);
    s = s.slice(at + 1);
  }
  let port: number | undefined;
  const colon = s.lastIndexOf(":");
  if (colon >= 0) {
    const p = Number(s.slice(colon + 1));
    if (Number.isInteger(p) && p > 0 && p < 65536) {
      port = p;
      s = s.slice(0, colon);
    }
  }
  return { host: s, user, port };
}

// A terminal sends CR for Enter; convert newlines before sending pasted or
// scripted text so each line executes on the device.
export function toCr(text: string): string {
  return text.replace(/\r?\n/g, "\r");
}

export function savedToSpec(s: SavedSession): Spec {
  if (s.kind === "ssh") {
    return { kind: "ssh", host: s.host ?? "", user: s.user, port: s.port, legacy: !!s.legacy, jump: s.jump };
  }
  if (s.kind === "serial") {
    return { kind: "serial", path: s.path ?? "", baud: s.baud ?? 9600, framing: s.framing, flow: s.flow };
  }
  if (s.kind === "tcp") {
    return { kind: "tcp", host: s.host ?? "", port: s.port ?? 23, telnet: !!s.telnet };
  }
  return { kind: "local" };
}

// What the connect bar's target field means. `telnet://host[:port]` and
// `tcp://host:port` open a TCP session; anything else is an SSH target.
export function parseConnect(raw: string, legacy: boolean, jump?: string): Spec | null {
  const s = raw.trim();
  const m = /^(telnet|tcp):\/\/(.*)$/i.exec(s);
  if (m) {
    const telnet = m[1].toLowerCase() === "telnet";
    const { host, port } = parseTarget(m[2]);
    // Telnet has a well-known port; a raw socket does not.
    const p = port ?? (telnet ? 23 : undefined);
    if (!host || !p) return null;
    return { kind: "tcp", host, port: p, telnet };
  }
  const { host, user, port } = parseTarget(s);
  if (!host) return null;
  return { kind: "ssh", host, user, port, legacy, jump };
}

// Serial framing as engineers write it: data bits, parity, stop bits — "8N1",
// "7E1", "8N2". Returns null for anything a UART can't do.
export function parseFraming(
  raw: string
): { dataBits: number; parity: "none" | "odd" | "even"; stopBits: number } | null {
  const m = /^([5-8])([NOE])([12])$/i.exec(raw.trim());
  if (!m) return null;
  const parity = { N: "none", O: "odd", E: "even" }[m[2].toUpperCase()] as "none" | "odd" | "even";
  return { dataBits: Number(m[1]), parity, stopBits: Number(m[3]) };
}

// The vault key for a tab's *enable* secret — distinct from its login password,
// and available for serial and telnet tabs too (where enable is most used).
export function enableKey(spec: Spec): string | null {
  if (spec.kind === "local") return null;
  return `enable:${sshKey(spec) ?? specTitle(spec)}`;
}
